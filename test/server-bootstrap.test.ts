import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { TokenStore, type TokenSource } from "../src/auth/index.js";
import { createSamplingHook } from "../src/learning/index.js";
import { createToolTable, defineTool, type KitToolContext } from "../src/primitives/index.js";
import { createKitServer } from "../src/server/index.js";
import { callTool, connectedClient } from "../src/testing/index.js";
import {
  assertNotInKubernetes,
  loadServerEnv,
  setLogLevel,
  type ServerEnv,
} from "../src/util/index.js";
import { acmeProfile } from "./helpers.js";

/*
 * The prefix-driven env loader with its Kubernetes guard, the
 * sampling hook, and createKitServer.
 */

setLogLevel("error");
const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "kit-boot-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env.KUBERNETES_SERVICE_HOST;
});

const load = (env: NodeJS.ProcessEnv, samplingDefault?: boolean) =>
  loadServerEnv({
    prefix: "ACME_MCP",
    toolPrefix: "acme",
    appDirName: ".acme-mcp",
    env,
    ...(samplingDefault === undefined ? {} : { samplingDefault }),
  });

describe("loadServerEnv", () => {
  it("defaults to stdio, local, port 3000, writes off, learning on", () => {
    const env = load({});
    expect(env).toMatchObject({
      transport: "stdio",
      httpAuth: "local",
      httpPort: 3000,
      logLevel: "info",
      writesEnabled: false,
      writesEnvVar: "ACME_MCP_ENABLE_WRITES",
      samplingEnabled: false,
      inKubernetes: false,
    });
    expect(env.learning).toMatchObject({ prefix: "acme", enabled: true, compiledCap: 30 });
    expect(env.learning.compiledDir).toMatch(/\.acme-mcp[/\\]compiled$/);
  });

  it("reads every variable under the prefix", () => {
    const env = load({
      ACME_MCP_TRANSPORT: "http",
      ACME_MCP_HTTP_AUTH: "local",
      ACME_MCP_HTTP_PORT: "8080",
      ACME_MCP_LOG_LEVEL: "debug",
      ACME_MCP_COMPILED_DIR: "/c",
      ACME_MCP_PROMOTE_AFTER: "5",
    });
    expect(env).toMatchObject({ httpAuth: "local", httpPort: 8080, logLevel: "debug" });
    expect(env.learning).toMatchObject({ compiledDir: "/c", promoteAfter: 5 });
  });

  it("turns writes on only for exactly 'true'", () => {
    for (const value of ["", "1", "TRUE", "yes", "true "]) {
      expect(load({ ACME_MCP_ENABLE_WRITES: value }).writesEnabled, value).toBe(false);
    }
    expect(load({ ACME_MCP_ENABLE_WRITES: "true" }).writesEnabled).toBe(true);
  });

  it("defaults HTTP to bearer with learning off; stdio is always local", () => {
    expect(load({ ACME_MCP_TRANSPORT: "http" })).toMatchObject({
      httpAuth: "bearer",
      learning: { enabled: false },
    });
    expect(load({ ACME_MCP_HTTP_AUTH: "bearer" }).httpAuth).toBe("local");
  });

  it("sampling follows the server's default, and exactly 'false' turns it off", () => {
    expect(load({}, true).samplingEnabled).toBe(true);
    expect(load({ ACME_MCP_ENABLE_SAMPLING: "false" }, true).samplingEnabled).toBe(false);
  });

  it("rejects bad values", () => {
    expect(() => load({ ACME_MCP_TRANSPORT: "sse" })).toThrow(/ACME_MCP_TRANSPORT/);
    expect(() => load({ ACME_MCP_TRANSPORT: "http", ACME_MCP_HTTP_AUTH: "open" })).toThrow(
      /must be "local" or "bearer"/,
    );
    expect(() => load({ ACME_MCP_HTTP_PORT: "1e5" })).toThrow(/positive integer/);
  });

  it("assertNotInKubernetes names what it refused", () => {
    expect(() => assertNotInKubernetes("A token file", undefined, {})).not.toThrow();
    expect(() =>
      assertNotInKubernetes("A token file", undefined, { KUBERNETES_SERVICE_HOST: "10.0.0.1" }),
    ).toThrow(/A token file is refused inside Kubernetes/);
  });

  it("the Kubernetes guard refuses local HTTP inside a cluster", () => {
    expect(() =>
      load({
        ACME_MCP_TRANSPORT: "http",
        ACME_MCP_HTTP_AUTH: "local",
        KUBERNETES_SERVICE_HOST: "10.0.0.1",
      }),
    ).toThrow(/inside a cluster/);
    expect(load({ ACME_MCP_TRANSPORT: "http", KUBERNETES_SERVICE_HOST: "10.0.0.1" })).toMatchObject(
      { httpAuth: "bearer", inKubernetes: true },
    );
  });
});

describe("createSamplingHook", () => {
  const input = { goal: "list issues", candidates: [{ endpoint_id: "x", title: "X", path: "/x" }] };

  it("parses the client model's answer", async () => {
    const sample = createSamplingHook(
      async () => ({
        content: {
          type: "text",
          text: 'ok {"endpoint_id":"x","cluster_id":"c","confidence":"high"}',
        },
      }),
      { vendorLabel: "Acme" },
    );
    expect(await sample(input)).toMatchObject({ endpoint_id: "x", confidence: "high" });
  });

  it("degrades a timeout to low confidence, and rethrows anything else", async () => {
    const slow = createSamplingHook(() => new Promise(() => undefined), {
      vendorLabel: "Acme",
      timeoutMs: 10,
    });
    expect(await slow(input)).toMatchObject({ confidence: "low", timed_out: true });
    const sdkTimeout = createSamplingHook(
      async () => {
        throw new McpError(ErrorCode.RequestTimeout, "t");
      },
      { vendorLabel: "Acme" },
    );
    expect(await sdkTimeout(input)).toMatchObject({ timed_out: true });
    const refused = createSamplingHook(
      async () => {
        throw new Error("no sampling");
      },
      { vendorLabel: "Acme" },
    );
    await expect(refused(input)).rejects.toThrow(/no sampling/);
  });
});

describe("createKitServer", () => {
  type Ctx = KitToolContext & { tokenSeen?: string };
  const echo = defineTool<Ctx, Record<string, never>>({
    name: "acme_token",
    title: "Token",
    description: "Returns the token this call runs under.",
    inputSchema: {},
    handler: async (_args, ctx) => ({ token: await ctx.auth.getAccessToken() }),
  });
  const sampled = defineTool<Ctx, Record<string, never>>({
    name: "acme_sampled",
    title: "Sampled",
    description: "Says whether a sampling hook is bound.",
    inputSchema: {},
    handler: async (_args, ctx) => ({ bound: typeof ctx.sample === "function" }),
  });
  const table = () =>
    createToolTable<Ctx>({
      tools: [echo, sampled],
      profile: { ...acmeProfile(), extraTools: [] } as never,
      auditActor: async () => "tester",
    });
  const fixed = (token: string): TokenSource => ({
    getAccessToken: async () => token,
    describe: () => ({ expiresAt: null, scope: null, origin: "machine-store" }),
  });
  const kit = (env: ServerEnv, operator?: (env: ServerEnv) => TokenSource) =>
    createKitServer<Ctx>({
      name: "acme-mcp",
      version: "0.0.0",
      env,
      table: table(),
      appDir: tempDir(),
      audit: () => undefined,
      context: (base) => ({ ...base }),
      sampling: { vendorLabel: "Acme" },
      ...(operator ? { operator } : {}),
    });

  it("stdio runs every call under the operator credential", async () => {
    const server = kit(load({}), () => fixed("operator-token"));
    const client = await connectedClient(server.createServer());
    expect(await callTool(client, "acme_token")).toEqual({ token: "operator-token" });
    expect(server.readiness.operatorToken?.()).toEqual({ ok: true });
  });

  it("bearer mode builds no operator and runs each request as its caller", async () => {
    let built = 0;
    const server = kit(load({ ACME_MCP_TRANSPORT: "http" }), () => {
      built += 1;
      return fixed("operator-token");
    });
    expect(built).toBe(0);
    expect(server.operator).toBeUndefined();
    expect(server.readiness.operatorToken).toBeUndefined();
    const client = await connectedClient(
      server.buildServer({ bearerToken: "caller-token", requestId: "r1" }),
    );
    expect(await callTool(client, "acme_token")).toEqual({ token: "caller-token" });
    const anonymous = await connectedClient(server.buildServer({ requestId: "r2" }));
    const result = await anonymous.callTool({ name: "acme_token", arguments: {} });
    expect(result.isError).toBe(true);
  });

  it("binds a sampling hook only when the env turns sampling on", async () => {
    const off = await connectedClient(kit(load({}), () => fixed("t")).createServer());
    expect(await callTool(off, "acme_sampled")).toEqual({ bound: false });
    const on = await connectedClient(kit(load({}, true), () => fixed("t")).createServer());
    expect(await callTool(on, "acme_sampled")).toEqual({ bound: true });
  });

  it("local mode with no operator refuses to build a context", () => {
    expect(() => kit(load({})).context()).toThrow(/No operator credential/);
  });

  it("readiness fails in local mode with an empty token store", () => {
    const dir = tempDir();
    const server = kit(load({}), () => new TokenStore({ dir, refreshGrant: async () => ({}) }));
    expect(server.readiness.operatorToken?.()).toMatchObject({ ok: false });
  });

  it("the Kubernetes guard refuses a file-based token store in a cluster", () => {
    const dir = tempDir();
    process.env.KUBERNETES_SERVICE_HOST = "10.0.0.1";
    expect(() =>
      kit(load({}), () => new TokenStore({ dir, refreshGrant: async () => ({}) })),
    ).toThrow(/file-based token store is refused inside Kubernetes/);
    // A fixed token is not a store on disk.
    expect(() => kit(load({}), () => fixed("t"))).not.toThrow();
  });
  it("Puts the config_* fields on /healthz and logs them once at start", async () => {
    const config = {
      values: {},
      source: "env" as const,
      mode: "local" as const,
      adopted: true,
      storeConfigured: true,
      environment: "local" as const,
      developer: "11111111-2222-4333-8444-555555555555",
      overridden: [],
      heldBack: ["ACME_MCP_ENABLE_WRITES"],
      fetchedAt: new Date().toISOString(),
      ageMs: 0,
      service: "acme-mcp",
    };
    const env = {
      ...load({ ACME_MCP_TRANSPORT: "http", ACME_MCP_HTTP_AUTH: "bearer" }),
      httpPort: 0,
    };
    const server = createKitServer<Ctx>({
      name: "acme-mcp",
      version: "0.0.0",
      env,
      table: table(),
      appDir: tempDir(),
      audit: () => undefined,
      context: (base) => ({ ...base }),
      config,
      http: { httpHost: "127.0.0.1" },
    });
    expect(server.health()).toMatchObject({
      config_source: "env",
      config_held_back: ["ACME_MCP_ENABLE_WRITES"],
    });
    const lines: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((c: unknown) => {
      lines.push(String(c));
      return true;
    });
    let handle: Awaited<ReturnType<typeof server.start>>;
    try {
      setLogLevel("info");
      handle = await server.start();
    } finally {
      spy.mockRestore();
      setLogLevel("error");
    }
    try {
      const body = (await (
        await fetch(`http://127.0.0.1:${handle!.port}/healthz`)
      ).json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        status: "ok",
        config_mode: "local",
        config_adopted: true,
        config_source: "env",
        config_service: "acme-mcp",
        config_developer: "11111111-2222-4333-8444-555555555555",
        config_overridden: [],
        config_held_back: ["ACME_MCP_ENABLE_WRITES"],
      });
      expect(typeof body.config_age_ms).toBe("number");
    } finally {
      await handle!.close();
    }
    const configLines = lines.filter((l) => l.includes('"event":"config"'));
    expect(configLines).toHaveLength(1);
    expect(configLines[0]).toContain('"config_source":"env"');
  });

  it("Without config, /healthz stays { status: ok }", async () => {
    const env = {
      ...load({ ACME_MCP_TRANSPORT: "http", ACME_MCP_HTTP_AUTH: "bearer" }),
      httpPort: 0,
    };
    const server = createKitServer<Ctx>({
      name: "acme-mcp",
      version: "0.0.0",
      env,
      table: table(),
      appDir: tempDir(),
      audit: () => undefined,
      context: (base) => ({ ...base }),
      http: { httpHost: "127.0.0.1" },
    });
    expect(server.health()).toBeUndefined();
    const handle = await server.start();
    try {
      expect(await (await fetch(`http://127.0.0.1:${handle!.port}/healthz`)).json()).toEqual({
        status: "ok",
      });
    } finally {
      await handle!.close();
    }
  });
});
