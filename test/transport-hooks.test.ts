import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  resolveBindHost,
  runHttp,
  runningInContainer,
  type HttpHandle,
  type HttpTransportOptions,
  type PerRequest,
} from "../src/transport/http.js";
import { passthroughToolTable, type KitToolContext } from "../src/primitives/index.js";
import { createKitServer } from "../src/server/index.js";
import { connectedClient } from "../src/testing/index.js";
import { fileAuditWriter } from "../src/util/audit.js";
import { loadDotenv } from "../src/util/dotenv.js";
import { loadServerEnv, setLogLevel } from "../src/util/index.js";

/*
 * The transport hooks a server needs to drop its
 * own HTTP servers. Every option is opt-in; the defaults are pinned by
 * http-transport.test.ts and util.test.ts.
 */

setLogLevel("error");
const handles: HttpHandle[] = [];
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(handles.map((h) => h.close()));
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "kit-hooks-"));
  dirs.push(d);
  return d;
};

const server = () => new McpServer({ name: "kit-test", version: "0.0.0" });

async function start(opts: Partial<HttpTransportOptions> = {}) {
  const handle = await runHttp({
    serverName: "kit-test",
    httpAuth: "bearer",
    httpPort: 0,
    httpHost: "127.0.0.1",
    buildServer: () => server(),
    ...opts,
  });
  handles.push(handle);
  return `http://127.0.0.1:${handle.port}`;
}

const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
const post = (base: string, headers: Record<string, string> = {}, body = ping) =>
  fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body,
  });

describe("PerRequest.headers", () => {
  it("hands buildServer the request's headers, frozen, without authorization or cookie", async () => {
    const seen: PerRequest[] = [];
    const base = await start({
      buildServer: (perRequest) => {
        seen.push(perRequest);
        return server();
      },
    });
    const res = await post(base, {
      Authorization: "Bearer shared",
      Cookie: "s=1",
      "Proxy-Authorization": "Basic c2VjcmV0",
      "X-Api-Key": "k",
      "x-user-email": "ada@example.com",
    });
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    const headers = seen[0]!.headers!;
    expect(headers["x-user-email"]).toBe("ada@example.com");
    expect(headers.authorization).toBeUndefined();
    expect(headers.cookie).toBeUndefined();
    expect(headers["proxy-authorization"]).toBeUndefined();
    expect(headers["x-api-key"]).toBeUndefined();
    expect(Object.isFrozen(headers)).toBe(true);
    expect(seen[0]!.bearerToken).toBe("shared");
  });

  it("reaches createKitServer's context builder as base.request", async () => {
    const seen: (PerRequest | undefined)[] = [];
    const kit = createKitServer<KitToolContext>({
      name: "k",
      version: "0",
      env: loadServerEnv({
        prefix: "K_MCP",
        toolPrefix: "k",
        appDirName: ".k",
        env: { K_MCP_TRANSPORT: "http" },
      }),
      appDir: tempDir(),
      audit: () => undefined,
      context: (base) => {
        seen.push(base.request);
        return base;
      },
      table: passthroughToolTable(() => undefined),
    });
    kit.buildServer({
      bearerToken: "t",
      requestId: "r",
      headers: Object.freeze({ "x-user-email": "ada@example.com" }),
    });
    expect(seen[0]?.headers?.["x-user-email"]).toBe("ada@example.com");
    expect(seen[0]?.requestId).toBe("r");
  });
});

describe("verifyBearer", () => {
  it("a refusal answers 401 with the RFC 6750 error and never builds a server", async () => {
    const buildServer = vi.fn(() => server());
    const verifyBearer = vi.fn(() => ({ ok: false as const, message: "Wrong audience." }));
    const base = await start({ buildServer, verifyBearer });
    const res = await post(base, { Authorization: "Bearer wrong" });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe(
      'Bearer realm="kit-test", error="invalid_token"',
    );
    expect(await res.json()).toMatchObject({ error: { code: -32001, message: "Wrong audience." } });
    expect(verifyBearer).toHaveBeenCalledWith(
      "wrong",
      expect.objectContaining({ requestId: expect.any(String) }),
    );
    expect(buildServer).not.toHaveBeenCalled();
  });

  it("a check that throws refuses, and an unknown error code is sent as invalid_token", async () => {
    const buildServer = vi.fn(() => server());
    const throwing = await start({
      buildServer,
      verifyBearer: () => {
        throw new Error("jwks unreachable");
      },
    });
    expect((await post(throwing, { Authorization: "Bearer t" })).status).toBe(401);
    const odd = await start({
      buildServer,
      verifyBearer: () => ({ ok: false, error: 'x", evil="1' as "invalid_token" }),
    });
    const res = await post(odd, { Authorization: "Bearer t" });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe(
      'Bearer realm="kit-test", error="invalid_token"',
    );
    // A falsy or malformed verdict is a refusal, not an acceptance.
    const malformed = await start({
      buildServer,
      verifyBearer: () => undefined as unknown as { ok: true },
    });
    expect((await post(malformed, { Authorization: "Bearer t" })).status).toBe(401);
    expect(buildServer).not.toHaveBeenCalled();
  });

  it("an acceptance hands its claims to buildServer beside the token", async () => {
    const seen: PerRequest[] = [];
    const base = await start({
      verifyBearer: async (token, request) => ({
        ok: true,
        claims: { sub: `${token}-sub`, email: request.headers["x-user-email"] },
      }),
      buildServer: (perRequest) => {
        seen.push(perRequest);
        return server();
      },
    });
    expect((await post(base, { Authorization: "Bearer t", "x-user-email": "a@b" })).status).toBe(
      200,
    );
    expect(seen[0]).toMatchObject({
      bearerToken: "t",
      bearerClaims: { sub: "t-sub", email: "a@b" },
    });
  });

  it("checks a presented bearer on an open method too, and skips it when none is presented", async () => {
    const buildServer = vi.fn(() => server());
    const verifyBearer = vi.fn(() => ({ ok: false as const }));
    const base = await start({ buildServer, verifyBearer, openMethods: ["ping"] });
    expect((await post(base, { Authorization: "Bearer wrong" })).status).toBe(401);
    expect(buildServer).not.toHaveBeenCalled();
    expect((await post(base)).status).toBe(200);
    expect(verifyBearer).toHaveBeenCalledTimes(1);
    expect(buildServer).toHaveBeenCalledTimes(1);
  });

  it("with a check set, refuses an Authorization header that is not a usable bearer", async () => {
    const buildServer = vi.fn(() => server());
    const verifyBearer = vi.fn(() => ({ ok: true as const }));
    const base = await start({ buildServer, verifyBearer, openMethods: ["ping"] });
    for (const value of ["Basic Zm9v", "Bearer ", "Bearer    "]) {
      const res = await post(base, { Authorization: value });
      expect(res.status, value).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toBe(
        'Bearer realm="kit-test", error="invalid_request"',
      );
    }
    expect(verifyBearer).not.toHaveBeenCalled();
    expect(buildServer).not.toHaveBeenCalled();
  });

  it("refuses before reading the body", async () => {
    const verifyBearer = vi.fn(() => ({ ok: false as const }));
    const buildServer = vi.fn(() => server());
    const base = await start({ verifyBearer, buildServer });
    // Not JSON: a body read first would answer 400, not 401.
    expect((await post(base, { Authorization: "Bearer t" }, "not json")).status).toBe(401);
  });
});

describe("localHttpHost", () => {
  const local = { httpAuth: "local" as const };

  it("defaults to loopback, and ignores httpHost in local mode as before", () => {
    expect(resolveBindHost({ ...local }, {})).toBe("127.0.0.1");
    expect(resolveBindHost({ ...local, httpHost: "0.0.0.0" }, {})).toBe("127.0.0.1");
    expect(resolveBindHost({ httpAuth: "bearer" }, {})).toBe("0.0.0.0");
    expect(resolveBindHost({ httpAuth: "bearer", httpHost: "10.0.0.1" }, {})).toBe("10.0.0.1");
  });

  it("refuses a non-loopback bind outside a container", () => {
    expect(() =>
      resolveBindHost({ ...local, localHttpHost: "0.0.0.0", inContainer: false }, {}),
    ).toThrow(/refused outside a container/);
  });

  it("refuses it inside Kubernetes even in a container", () => {
    expect(() =>
      resolveBindHost(
        { ...local, localHttpHost: "0.0.0.0", inContainer: true },
        { KUBERNETES_SERVICE_HOST: "10.0.0.1" },
      ),
    ).toThrow(/inside Kubernetes/);
  });

  it("honours it in a container, and a loopback value anywhere", () => {
    expect(resolveBindHost({ ...local, localHttpHost: "0.0.0.0", inContainer: true }, {})).toBe(
      "0.0.0.0",
    );
    expect(resolveBindHost({ ...local, localHttpHost: "::1", inContainer: false }, {})).toBe("::1");
    // `localhost` goes through the hosts file, so it is not a loopback literal.
    expect(() =>
      resolveBindHost({ ...local, localHttpHost: "localhost", inContainer: false }, {}),
    ).toThrow(/refused outside a container/);
  });

  it("detects a container from /.dockerenv or /run/.containerenv", () => {
    expect(runningInContainer(() => false)).toBe(false);
    expect(runningInContainer((p) => p === "/.dockerenv")).toBe(true);
    expect(runningInContainer((p) => p === "/run/.containerenv")).toBe(true);
  });

  it("runHttp refuses to start with it on a laptop", async () => {
    await expect(
      runHttp({
        serverName: "kit-test",
        httpAuth: "local",
        httpPort: 0,
        localHttpHost: "0.0.0.0",
        inContainer: false,
        buildServer: () => server(),
      }),
    ).rejects.toThrow(/refused outside a container/);
  });

  const external = Object.values(networkInterfaces())
    .flat()
    .find((i) => i && i.family === "IPv4" && !i.internal)?.address;

  it.skipIf(!external)("runHttp in a container is reachable off loopback", async () => {
    const handle = await runHttp({
      serverName: "kit-test",
      httpAuth: "local",
      httpPort: 0,
      localHttpHost: "0.0.0.0",
      inContainer: true,
      buildServer: () => server(),
    });
    handles.push(handle);
    expect((await fetch(`http://${external}:${handle.port}/healthz`)).status).toBe(200);
  });
});

describe("passthroughToolTable", () => {
  it("leaves tools/list and the tool's output exactly as the server registered them", async () => {
    const kit = createKitServer<KitToolContext>({
      name: "hand",
      version: "0",
      env: loadServerEnv({
        prefix: "H_MCP",
        toolPrefix: "h",
        appDirName: ".h",
        env: { H_MCP_TRANSPORT: "http" },
      }),
      appDir: tempDir(),
      audit: () => undefined,
      context: (base) => base,
      table: passthroughToolTable((s) => {
        s.registerTool(
          "whoami",
          { description: "Who.", inputSchema: { n: z.number() } },
          ({ n }) => ({ content: [{ type: "text", text: "x".repeat(n) }] }),
        );
      }),
    });
    const client = await connectedClient(kit.buildServer({ bearerToken: "t", requestId: "r" }));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["whoami"]);
    expect(tools[0]!.description).toBe("Who.");
    const result = await client.callTool({ name: "whoami", arguments: { n: 50_000 } });
    expect(result.content).toEqual([{ type: "text", text: "x".repeat(50_000) }]);
    expect(kit.table.stats().servers).toBe(1);
  });
});

describe("loadDotenv allow", () => {
  it("takes only allowed keys, reports the rest by name, and never overrides the environment", () => {
    const p = join(tempDir(), ".env");
    writeFileSync(p, "A_ID=1\nA_SECRET=2\nNODE_OPTIONS=--require ./evil.js\nA_SET=file\n");
    const env: NodeJS.ProcessEnv = { A_SET: "shell" };
    const result = loadDotenv({ path: p, allow: ["A_ID", "A_SECRET", "A_SET"], env });
    expect(env).toEqual({ A_ID: "1", A_SECRET: "2", A_SET: "shell" });
    expect(result).toEqual({ applied: ["A_ID", "A_SECRET"], ignored: ["NODE_OPTIONS"] });
  });

  it("an empty allow-list takes nothing", () => {
    const p = join(tempDir(), ".env");
    writeFileSync(p, "A_ID=1\n");
    const env: NodeJS.ProcessEnv = {};
    expect(loadDotenv({ path: p, allow: [], env }).ignored).toEqual(["A_ID"]);
    expect(env).toEqual({});
  });
});

describe("fileAuditWriter omitParams", () => {
  it("leaves params out of the line", () => {
    const d = tempDir();
    const entry = {
      timestamp: "t",
      tool: "send_mail",
      projectId: "-",
      actor: "ada",
      params: { body: "private" },
    };
    fileAuditWriter(d, { omitParams: true })(entry);
    const line = JSON.parse(readFileSync(join(d, "audit.log"), "utf8").trim());
    expect(line).toEqual({ timestamp: "t", tool: "send_mail", projectId: "-", actor: "ada" });
    expect(entry.params).toEqual({ body: "private" });
  });
});

describe("routes", () => {
  it("serves extra paths, never sees /mcp, /healthz or /readyz, and 404s what it declines", async () => {
    const seen: string[] = [];
    const buildServer = vi.fn(() => server());
    const base = await start({
      buildServer,
      routes: (_req, res, url) => {
        seen.push(url.pathname);
        if (url.pathname !== "/authorize") return false;
        res.writeHead(302, { Location: "https://login.example/" });
        res.end();
        return true;
      },
    });
    const auth = await fetch(`${base}/authorize`, { redirect: "manual" });
    expect(auth.status).toBe(302);
    expect((await fetch(`${base}/other`)).status).toBe(404);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/readyz`)).status).toBe(200);
    // /mcp keeps its bearer check: the route handler cannot answer it.
    expect((await post(base)).status).toBe(401);
    expect(seen).toEqual(["/authorize", "/other"]);
    expect(buildServer).not.toHaveBeenCalled();
  });
});
