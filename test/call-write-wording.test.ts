import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { TokenSource } from "../src/auth/index.js";
import { buildCatalogIndex, op, resource } from "../src/catalog/index.js";
import {
  createPrimitives,
  createToolTable,
  registerAll,
  type VendorProfile,
} from "../src/primitives/index.js";
import { createKitServer, READ_ONLY_HEADER } from "../src/server/index.js";
import { connectedClient } from "../src/testing/index.js";
import { loadServerEnv, setLogLevel } from "../src/util/index.js";
import { acmeCtx, acmeProfile, bareServer, cleanupDirs, type AcmeCtx } from "./helpers.js";

/*
 * Every sentence and field that names `<prefix>_call_write` depends
 * on whether that tool is registered for the caller. A server that runs
 * read-only (writes off, or a request carrying the read-only header) says
 * plainly that writes are not available, and never names a tool it does not
 * offer. With writes on, the wording is exactly what it was.
 */

setLogLevel("error");
const dirs: string[] = [];
afterEach(() => {
  cleanupDirs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const token: TokenSource = {
  getAccessToken: async () => "t",
  describe: () => ({ expiresAt: null, scope: null, origin: "request" }),
};

/** acme with a resource() catalog, whose generated write ops name acme_call_write. */
function profile(): VendorProfile<AcmeCtx> {
  return {
    ...acmeProfile(),
    index: buildCatalogIndex([
      ...resource(
        {
          group: "issues",
          name: "issues",
          title: "Issues",
          collection: "projects/{project_id}/issues",
          create: true,
          destroy: true,
        },
        { prefix: "acme" },
      ),
      op({
        id: "issues.close",
        group: "issues",
        title: "Close issue",
        method: "POST",
        path: "projects/{project_id}/issues/{id}/close",
      }),
    ]),
  };
}

async function client(writes: boolean): Promise<Client> {
  const p = profile();
  const tools = createPrimitives(p, { auditActor: async () => "tester" });
  const server = bareServer();
  registerAll(server, acmeCtx(token, [], { writes }), {
    tools,
    profile: p,
    auditActor: async () => "tester",
  });
  return connectedClient(server);
}

async function descriptions(c: Client): Promise<Record<string, string>> {
  const { tools } = await c.listTools();
  return Object.fromEntries(tools.map((t) => [t.name, t.description ?? ""]));
}

function text(res: unknown): string {
  return ((res as { content?: Array<{ text: string }> }).content ?? [])[0]?.text ?? "";
}

const NOT_AVAILABLE = "Writes are not available through this server.";

describe("call_write wording with writes off", () => {
  it("no tool description names acme_call_write", async () => {
    const d = await descriptions(await client(false));
    expect(Object.keys(d)).not.toContain("acme_call_write");
    for (const [name, description] of Object.entries(d)) {
      expect(description, name).not.toContain("call_write");
    }
    expect(d.acme_call).toContain(NOT_AVAILABLE);
    expect(d.acme_solve).toContain(NOT_AVAILABLE);
  });

  it("call refuses a write without naming acme_call_write", async () => {
    const c = await client(false);
    const res = await c.callTool({
      name: "acme_call",
      arguments: { endpoint_id: "issues.create", project_id: "p1" },
    });
    expect(res.isError).toBe(true);
    expect(text(res)).not.toContain("call_write");
    expect(text(res)).toContain(NOT_AVAILABLE);
  });

  it("solve refuses a write without naming acme_call_write", async () => {
    const c = await client(false);
    const res = await c.callTool({
      name: "acme_solve",
      arguments: { goal: "close it", endpoint_id: "issues.close", project_id: "p1" },
    });
    expect(res.isError).toBe(true);
    expect(text(res)).not.toContain("call_write");
    expect(text(res)).toContain(NOT_AVAILABLE);
  });

  it("describe_endpoint of a write names no tool to call it with", async () => {
    const c = await client(false);
    for (const id of ["issues.create", "issues.delete", "issues.close"]) {
      const res = await c.callTool({
        name: "acme_describe_endpoint",
        arguments: { endpoint_id: id },
      });
      expect(res.isError, id).toBeFalsy();
      expect(text(res), id).not.toContain("call_write");
      const body = JSON.parse(text(res)) as { data: Record<string, unknown> };
      expect(body.data.call, id).toBeNull();
      expect(body.data.note, id).toBe(NOT_AVAILABLE);
    }
  });

  it("describe_endpoint of a read still names acme_call", async () => {
    const c = await client(false);
    const res = await c.callTool({
      name: "acme_describe_endpoint",
      arguments: { endpoint_id: "issues.list" },
    });
    const body = JSON.parse(text(res)) as { data: Record<string, unknown> };
    expect(body.data.call).toBe("acme_call");
    expect(body.data.note).toBeUndefined();
  });
});

describe("call_write wording with writes on is unchanged", () => {
  it("call and solve keep today's sentences", async () => {
    const d = await descriptions(await client(true));
    expect(d.acme_call).toContain("Writes must go to acme_call_write.");
    expect(d.acme_solve).toContain("Writes are never executed here (use acme_call_write).");
    expect(d.acme_call).not.toContain(NOT_AVAILABLE);
  });

  it("the refusal hints name acme_call_write", async () => {
    const c = await client(true);
    const call = await c.callTool({
      name: "acme_call",
      arguments: { endpoint_id: "issues.create", project_id: "p1" },
    });
    expect(text(call)).toContain("Use acme_call_write (requires ACME_MCP_ENABLE_WRITES=true).");
    const solve = await c.callTool({
      name: "acme_solve",
      arguments: { goal: "close it", endpoint_id: "issues.close", project_id: "p1" },
    });
    expect(text(solve)).toContain("Use acme_call_write. acme_solve never mutates.");
  });

  it("describe_endpoint names acme_call_write and keeps the catalog text", async () => {
    const c = await client(true);
    const res = await c.callTool({
      name: "acme_describe_endpoint",
      arguments: { endpoint_id: "issues.create" },
    });
    const body = JSON.parse(text(res)) as { data: Record<string, unknown> };
    expect(body.data.call).toBe("acme_call_write");
    expect(body.data.note).toBeUndefined();
    expect(body.data.description).toContain("Use acme_call_write.");
  });
});

describe(`the ${READ_ONLY_HEADER} request header`, () => {
  const kit = () => {
    const p = profile();
    return createKitServer<AcmeCtx>({
      name: "acme-mcp",
      version: "0.0.0",
      env: loadServerEnv({
        prefix: "ACME_MCP",
        toolPrefix: "acme",
        appDirName: ".acme-mcp",
        env: { ACME_MCP_TRANSPORT: "http", ACME_MCP_ENABLE_WRITES: "true" },
      }),
      table: createToolTable<AcmeCtx>({
        tools: createPrimitives(p, { auditActor: async () => "tester" }),
        profile: p,
        auditActor: async () => "tester",
      }),
      appDir: cleanupSafeDir(),
      audit: () => undefined,
      context: (base) => ({ ...base, upstream: [] }),
    });
  };

  it("is named x-mcp-read-only", () => {
    expect(READ_ONLY_HEADER).toBe("x-mcp-read-only");
  });

  it("makes a writes-on server read-only for that request alone", async () => {
    const server = kit();
    const readOnly = await connectedClient(
      server.buildServer({
        bearerToken: "caller",
        requestId: "r1",
        headers: Object.freeze({ [READ_ONLY_HEADER]: "true" }),
      }),
    );
    const ro = await descriptions(readOnly);
    expect(Object.keys(ro)).not.toContain("acme_call_write");
    for (const [name, description] of Object.entries(ro)) {
      expect(description, name).not.toContain("call_write");
    }

    const normal = await connectedClient(
      server.buildServer({ bearerToken: "caller", requestId: "r2", headers: Object.freeze({}) }),
    );
    expect(Object.keys(await descriptions(normal))).toContain("acme_call_write");
  });

  it("only the exact value true turns it on; it can never turn writes on", async () => {
    const server = kit();
    for (const value of ["false", "1", "TRUE", ""]) {
      const c = await connectedClient(
        server.buildServer({
          bearerToken: "caller",
          requestId: "r",
          headers: Object.freeze({ [READ_ONLY_HEADER]: value }),
        }),
      );
      expect(Object.keys(await descriptions(c)), value).toContain("acme_call_write");
    }
  });
});

function cleanupSafeDir(): string {
  const d = mkdtempSync(join(tmpdir(), "kit-ro-"));
  dirs.push(d);
  return d;
}
