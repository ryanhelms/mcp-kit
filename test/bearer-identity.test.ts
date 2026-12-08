import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  RequestTokenSource,
  tokenSourceForRequest,
  isPersistent,
  type TokenSource,
} from "../src/auth/tokenSource.js";
import { TokenStore } from "../src/auth/tokenStore.js";
import { createPrimitives, registerAll } from "../src/primitives/index.js";
import { runHttp, type HttpHandle, type HttpTransportOptions } from "../src/transport/http.js";
import {
  acmeCtx,
  acmeProfile,
  bareServer,
  cleanupDirs,
  MCP_HEADERS,
  type Upstream,
} from "./helpers.js";

/*
 * The paths that carry identity were the least tested.
 * Ported from a server's http-auth and hardening-auth suites and re-targeted
 * at the kit, so every server built on runHttp + createPrimitives inherits
 * them. The failure they guard against is silent: a fallback to a stored
 * token would let every caller act as whoever ran the login, bypassing the
 * vendor's own per-user permissions.
 */

const handles: HttpHandle[] = [];
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(handles.map((h) => h.close()));
});
afterEach(() => {
  cleanupDirs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const profile = acmeProfile();
const tools = createPrimitives(profile, { auditActor: async () => "tester" });

/** A real kit server: the generated primitives over the acme profile. */
async function startAcme(
  opts: { httpAuth?: "bearer" | "local"; localAuth?: TokenSource } & Partial<HttpTransportOptions>,
) {
  const upstream: Upstream[] = [];
  const buildServer = vi.fn(({ bearerToken }: { bearerToken?: string }) => {
    const auth = tokenSourceForRequest(opts.httpAuth ?? "bearer", bearerToken, opts.localAuth);
    if (!auth) throw new Error("test misconfigured: no credential for this request");
    const server = bareServer();
    registerAll(server, acmeCtx(auth, upstream), {
      tools,
      profile,
      auditActor: async () => "tester",
    });
    return server;
  });
  const handle = await runHttp({
    serverName: "acme-test",
    httpAuth: opts.httpAuth ?? "bearer",
    httpPort: 0,
    httpHost: "127.0.0.1",
    ...opts,
    buildServer,
  });
  handles.push(handle);
  return { url: new URL(`http://127.0.0.1:${handle.port}/mcp`), upstream, buildServer };
}

async function client(url: URL, headers: Record<string, string> = {}) {
  const c = new Client({ name: "caller", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  return c;
}

const LIST = { name: "acme_call", arguments: { endpoint_id: "issues.list", project_id: "p1" } };

describe("bearer mode refuses a request that does not carry the caller's own token", () => {
  it("401s no Authorization header, names the scheme, and never builds a server", async () => {
    const { url, buildServer } = await startAcme({});
    const res = await fetch(url, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe('Bearer realm="acme-test"');
    const body = (await res.json()) as { error: { code: number; message: string } };
    expect(body.error.code).toBe(-32001);
    expect(body.error.message).toContain("Authorization: Bearer");
    expect(buildServer).not.toHaveBeenCalled();
  });

  it.each([
    ["another scheme", "Basic abc123"],
    ["a bare scheme", "Bearer"],
    ["a scheme with only whitespace", "Bearer    "],
    ["a token with no scheme", "abc123"],
    ["an unrelated scheme that ends in bearer", "NotBearer abc"],
  ])("401s %s and never builds a server", async (_label, header) => {
    const { url, buildServer } = await startAcme({});
    const res = await fetch(url, {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: header },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    expect(buildServer).not.toHaveBeenCalled();
  });

  it("accepts the scheme case-insensitively (RFC 7235) and trims the token", async () => {
    const { url, upstream } = await startAcme({});
    const c = await client(url, { Authorization: "bearer   TOKEN-LOWER  " });
    const res = await c.callTool(LIST);
    await c.close();
    expect(res.isError).toBeFalsy();
    expect(upstream.map((u) => u.token)).toEqual(["TOKEN-LOWER"]);
  });
});

describe("bearer mode runs each request as its own caller", () => {
  it("sends the caller's token on the upstream vendor call", async () => {
    const { url, upstream } = await startAcme({});
    const c = await client(url, { Authorization: "Bearer TOKEN-FOR-ALICE" });
    const res = await c.callTool(LIST);
    await c.close();
    expect(res.isError).toBeFalsy();
    expect(upstream).toEqual([
      { url: "projects/p1/issues", method: "GET", token: "TOKEN-FOR-ALICE" },
    ]);
  });

  it("keeps two callers' identities separate, one after the other", async () => {
    const { url, upstream } = await startAcme({});
    for (const who of ["TOKEN-ALICE", "TOKEN-BOB"]) {
      const c = await client(url, { Authorization: `Bearer ${who}` });
      await c.callTool(LIST);
      await c.close();
    }
    expect(upstream.map((u) => u.token)).toEqual(["TOKEN-ALICE", "TOKEN-BOB"]);
  });

  it("keeps identities separate when callers are in flight at the same time", async () => {
    const { url, upstream, buildServer } = await startAcme({});
    const who = Array.from({ length: 10 }, (_, i) => `TOKEN-${i}`);
    const clients = await Promise.all(
      who.map((t) => client(url, { Authorization: `Bearer ${t}` })),
    );
    // Each client calls twice, interleaved with every other client.
    await Promise.all(clients.flatMap((c) => [c.callTool(LIST), c.callTool(LIST)]));
    await Promise.all(clients.map((c) => c.close()));
    const counts = new Map<string, number>();
    for (const u of upstream) counts.set(u.token, (counts.get(u.token) ?? 0) + 1);
    expect(Object.fromEntries(counts)).toEqual(Object.fromEntries(who.map((t) => [t, 2])));
    // Every POST got its own server; none was reused across callers.
    for (const call of buildServer.mock.calls) expect(who).toContain(call[0].bearerToken);
  });

  it("an open method reaches buildServer with no token, so no stored identity can leak in", async () => {
    const { url, buildServer } = await startAcme({
      openMethods: ["initialize", "notifications/initialized", "tools/list"],
      localAuth: {
        getAccessToken: async () => "OPERATOR-TOKEN",
        describe: () => ({ expiresAt: null, scope: null, origin: "machine-store" }),
      },
    });
    const c = await client(url);
    expect((await c.listTools()).tools.map((t) => t.name)).toContain("acme_call");
    // tools/call is not open: refused before any server is built for it.
    const before = buildServer.mock.calls.length;
    await expect(c.callTool(LIST)).rejects.toThrow(/401|Unauthorized|Bearer/);
    await c.close().catch(() => undefined);
    expect(buildServer.mock.calls.length).toBe(before);
    for (const call of buildServer.mock.calls) expect(call[0].bearerToken).toBeUndefined();
  });
});

describe("local mode shares one process-lifetime token store across requests", () => {
  it("refreshes exactly once for N concurrent requests on an expired token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kit-bearer-"));
    dirs.push(dir);
    // Slow enough that all twelve requests are genuinely in flight at once.
    // With an instant stub the first refresh would persist before the second
    // request read the file, hiding a per-request store.
    const refreshGrant = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 50));
      return { access_token: "refreshed", refresh_token: "rotated", expires_in: 3600 };
    });
    const store = new TokenStore({ dir, refreshGrant });
    store.save({
      accessToken: "expired",
      refreshToken: "rt",
      expiresAt: Date.now() - 1000,
      scope: "data:read",
      obtainedAt: Date.now() - 3_600_000,
    });
    const { url, upstream } = await startAcme({ httpAuth: "local", localAuth: store });
    const clients = await Promise.all(Array.from({ length: 12 }, () => client(url)));
    const results = await Promise.all(clients.map((c) => c.callTool(LIST)));
    await Promise.all(clients.map((c) => c.close()));
    expect(results.every((r) => !r.isError)).toBe(true);
    // Twelve stores would fire twelve refreshes, and refresh-token rotation
    // would invalidate eleven of them.
    expect(refreshGrant).toHaveBeenCalledTimes(1);
    expect(upstream.map((u) => u.token)).toEqual(Array(12).fill("refreshed"));
  });
});

describe("TokenSource contract", () => {
  it("a request token reports its origin and cannot be persisted", async () => {
    const src = new RequestTokenSource("abc");
    expect(src.describe()).toEqual({ expiresAt: null, scope: null, origin: "request" });
    expect(isPersistent(src)).toBe(false);
    await expect(src.getAccessToken()).resolves.toBe("abc");
  });

  it("the machine store reports expiry, scope, and is persistable", () => {
    const dir = mkdtempSync(join(tmpdir(), "kit-bearer-"));
    dirs.push(dir);
    const store = new TokenStore({ dir, refreshGrant: async () => ({}) });
    store.save({
      accessToken: "a",
      refreshToken: "r",
      expiresAt: Date.now() + 3_600_000,
      scope: "data:read",
      obtainedAt: Date.now(),
    });
    const info = store.describe();
    expect(info.origin).toBe("machine-store");
    expect(info.scope).toContain("data:read");
    expect(typeof info.expiresAt).toBe("number");
    expect(isPersistent(store)).toBe(true);
  });
});
