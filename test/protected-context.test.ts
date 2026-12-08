import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { RequestTokenSource } from "../src/auth/tokenSource.js";
import { defineView } from "../src/apps/index.js";
import { collectArgs, executeById, type ExecuteHooks } from "../src/catalog/index.js";
import {
  createPrimitives,
  createToolTable,
  encodeViewCursor,
  runCompiled,
} from "../src/primitives/index.js";
import type { CompiledPlan } from "../src/learning/types.js";
import {
  ACME_INDEX,
  acmeCtx,
  acmeProfile,
  bareServer,
  cleanupDirs,
  learningConfig,
} from "./helpers.js";

const PROTECTED = new Set(["project_id"]);
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  cleanupDirs();
});

const view = defineView({
  name: "acme_scope_view",
  title: "Scoped records",
  description: "Records in one chosen project.",
  html: { text: "<!doctype html><html><body></body></html>" },
  outputSchema: { type: "object", properties: {} },
  endpoints: ["issues.list"],
  writeEndpoints: ["issues.create"],
  run: async () => ({ summary: "Scoped records.", data: {} }),
});

function plan(project = "$project_id"): CompiledPlan {
  return {
    name: "acme_scoped_issues",
    title: "Scoped issues",
    description: "Read the chosen project.",
    write: false,
    endpointId: "issues.list",
    params: [],
    argTemplate: { project_id: project },
    cluster: "scoped_issues",
    hits: 3,
    createdAt: new Date(0).toISOString(),
    lastUsedAt: new Date(0).toISOString(),
  };
}

async function connected(guarded = true) {
  const profile = acmeProfile();
  const originalHooks = profile.executeHooks;
  profile.executeHooks = (ctx): ExecuteHooks => ({
    ...originalHooks(ctx),
    ...(guarded ? { protectedContextKeys: PROTECTED } : {}),
  });
  const source = new RequestTokenSource("one-request-token");
  const getToken = vi.fn(() => source.getAccessToken());
  const auth = { getAccessToken: getToken, describe: () => source.describe() };
  const ctx = acmeCtx(auth, [], { writes: true, learning: learningConfig(true) });
  const audit = vi.fn();
  const auditActor = vi.fn(async () => "actor");
  ctx.audit = audit;
  const table = createToolTable({
    profile,
    tools: createPrimitives(profile, { auditActor }),
    auditActor,
    views: [view],
  });
  const server = bareServer();
  table.register(server, ctx);
  const client = new Client({ name: "scope-test", version: "1" });
  clients.push(client);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, ctx, profile, audit, auditActor, getToken };
}

describe("opt-in protected context", () => {
  it("preserves legacy nested precedence unless adopted", () => {
    expect(collectArgs({ project_id: "first" }, { project_id: "second" })).toEqual({
      project_id: "second",
    });
  });

  it("accepts equal serialized scopes, nested-only scope and unrelated overrides", () => {
    expect(
      collectArgs(
        { project_id: "42", filter: "old" },
        { project_id: 42, filter: "new" },
        PROTECTED,
      ),
    ).toEqual({ project_id: "42", filter: "new" });
    expect(collectArgs({}, { project_id: "42" }, PROTECTED)).toEqual({ project_id: "42" });
  });

  it("rejects a conflicting scope without disclosing either value", () => {
    expect(() =>
      collectArgs({ project_id: "secret-a" }, { project_id: "secret-b" }, PROTECTED),
    ).toThrow(/protected context.*project_id/i);
    try {
      collectArgs({ project_id: "secret-a" }, { project_id: "secret-b" }, PROTECTED);
    } catch (error) {
      expect(String(error)).not.toMatch(/secret-a|secret-b/);
    }
  });

  it.each([null, {}, [], "", Number.NaN, Number.POSITIVE_INFINITY].map((value) => [value]))(
    "rejects malformed protected values before flattening: %j",
    (project_id) => {
      expect(() => collectArgs({ project_id }, undefined, PROTECTED)).toThrow(/protected context/i);
      expect(() => collectArgs({ project_id: "42" }, { project_id }, PROTECTED)).toThrow(
        /protected context/i,
      );
    },
  );

  it("guards the exported catalog executor before any request", async () => {
    const request = vi.fn(async () => []);
    await expect(
      executeById(
        ACME_INDEX,
        "issues.list",
        {
          project_id: "chosen",
          args: { project_id: "other" },
        },
        { request, naming: { prefix: "acme" }, protectedContextKeys: PROTECTED },
      ),
    ).rejects.toThrow(/protected context/i);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ["acme_call", { endpoint_id: "issues.list" }],
    ["acme_solve", { endpoint_id: "issues.list", goal: "list issues" }],
    ["acme_call_write", { endpoint_id: "issues.create", body: { title: "one" } }],
    ["acme_view_fetch", { endpoint_id: "issues.list", view: view.name }],
    ["acme_view_write", { endpoint_id: "issues.create", view: view.name, body: { title: "one" } }],
  ])("rejects conflicting scope through the actual %s registration", async (name, extra) => {
    const { client, ctx, audit, auditActor, getToken } = await connected();
    const result = await client.callTool({
      name,
      arguments: { ...extra, project_id: "chosen", args: { project_id: "other" } },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/protected context/i);
    expect(ctx.upstream).toEqual([]);
    expect(audit).not.toHaveBeenCalled();
    expect(auditActor).not.toHaveBeenCalled();
    expect(getToken).not.toHaveBeenCalled();
  });

  it("continues to execute legacy nested overrides through MCP", async () => {
    const { client, ctx } = await connected(false);
    const result = await client.callTool({
      name: "acme_call",
      arguments: {
        endpoint_id: "issues.list",
        project_id: "chosen",
        args: { project_id: "other" },
      },
    });
    expect(result.isError).toBeFalsy();
    expect(ctx.upstream[0]?.url).toBe("projects/other/issues");
  });

  it("executes an agreed context with the request's own credential", async () => {
    const { client, ctx } = await connected();
    const result = await client.callTool({
      name: "acme_call",
      arguments: {
        endpoint_id: "issues.list",
        project_id: "chosen",
        args: { project_id: "chosen" },
      },
    });
    expect(result.isError).toBeFalsy();
    expect(ctx.upstream).toEqual([
      { url: "projects/chosen/issues", method: "GET", token: "one-request-token" },
    ]);
  });

  it.each(["other", undefined])(
    "rejects a cursor that replaces or drops explicit scope: %s",
    async (project) => {
      const { client, ctx, audit } = await connected();
      const cursor = encodeViewCursor({
        e: "issues.list",
        a: project ? { project_id: project } : {},
        s: 0,
      });
      const result = await client.callTool({
        name: "acme_view_fetch",
        arguments: {
          view: view.name,
          project_id: "chosen",
          cursor,
        },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toMatch(/protected context/i);
      expect(ctx.upstream).toEqual([]);
      expect(audit).not.toHaveBeenCalled();
    },
  );

  it("accepts an agreed cursor and a cursor-only continuation", async () => {
    const { client, ctx } = await connected();
    const cursor = encodeViewCursor({ e: "issues.list", a: { project_id: "chosen" }, s: 0 });
    for (const context of [{ project_id: "chosen" }, {}]) {
      const result = await client.callTool({
        name: "acme_view_fetch",
        arguments: {
          view: view.name,
          cursor,
          ...context,
        },
      });
      expect(result.isError).toBeFalsy();
    }
    expect(ctx.upstream.map((entry) => entry.url)).toEqual([
      "projects/chosen/issues",
      "projects/chosen/issues",
    ]);
  });

  it("preserves caller context in a compiled tool's registered schema", async () => {
    const { client, ctx } = await connected();
    ctx.host!.registerCompiled(plan("other"));
    const listed = (await client.listTools()).tools.find(
      (tool) => tool.name === "acme_scoped_issues",
    );
    expect(listed?.inputSchema.properties).toHaveProperty("project_id");
    const result = await client.callTool({
      name: "acme_scoped_issues",
      arguments: { project_id: "chosen" },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/protected context/i);
    expect(ctx.upstream).toEqual([]);
  });

  it.each([false, true])(
    "guards direct compiled execution before audit or vendor access (write=%s)",
    async (write) => {
      const { ctx, profile, audit, auditActor } = await connected();
      const compiled = {
        ...plan("other"),
        write,
        endpointId: write ? "issues.create" : "issues.list",
      };
      await expect(
        runCompiled(compiled, { project_id: "chosen" }, ctx, profile, auditActor),
      ).rejects.toThrow(/protected context/i);
      expect(ctx.upstream).toEqual([]);
      expect(audit).not.toHaveBeenCalled();
      expect(auditActor).not.toHaveBeenCalled();
    },
  );

  it("executes a matching compiled context and an audited write", async () => {
    const { client, ctx, audit, auditActor } = await connected();
    ctx.host!.registerCompiled(plan());
    const read = await client.callTool({
      name: "acme_scoped_issues",
      arguments: { project_id: "chosen" },
    });
    const write = await client.callTool({
      name: "acme_call_write",
      arguments: {
        endpoint_id: "issues.create",
        project_id: "chosen",
        args: { project_id: "chosen" },
        body: { title: "one" },
      },
    });
    expect(read.isError).toBeFalsy();
    expect(write.isError).toBeFalsy();
    expect(ctx.upstream).toEqual([
      { url: "projects/chosen/issues", method: "GET", token: "one-request-token" },
      { url: "projects/chosen/issues", method: "POST", token: "one-request-token" },
    ]);
    expect(auditActor).toHaveBeenCalledOnce();
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "chosen", actor: "actor" }),
    );
  });

  it("guards solve's compiled path before nested arguments lose the original scope", async () => {
    const { client, ctx } = await connected();
    ctx.host!.registerCompiled(plan());
    const result = await client.callTool({
      name: "acme_solve",
      arguments: {
        goal: "list issues",
        cluster_id: "scoped_issues",
        project_id: "chosen",
        args: { project_id: "other" },
      },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/protected context/i);
    expect(ctx.upstream).toEqual([]);
  });

  it("rejects conflicting scope before sampling, outside its fallback catch", async () => {
    const { client, ctx } = await connected();
    ctx.config.samplingEnabled = true;
    const sample = vi.fn(async () => ({
      endpoint_id: "issues.list",
      confidence: "high" as const,
      cluster_id: "scoped_issues",
      args: {},
      why: "Read the requested issues.",
    }));
    ctx.sample = sample;
    const result = await client.callTool({
      name: "acme_solve",
      arguments: {
        goal: "list issues",
        project_id: "chosen",
        args: { project_id: "other" },
      },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/protected context/i);
    expect(sample).not.toHaveBeenCalled();
    expect(ctx.upstream).toEqual([]);
  });
});
