import { afterAll, describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  matchesDevOrigin,
  runHttp,
  type HttpHandle,
  type HttpTransportOptions,
} from "../src/transport/http.js";

/*
 * Two transport options the MCP Apps work needs.
 *
 * 1. allowedDevOrigins (correction 11). Local mode answers 403 to any Origin
 *    that is not localhost — the DNS-rebinding defence. A server behind the
 *    local reverse proxy is reached from https://<name>.dev.example.localhost,
 *    so the plan's dev loop could not reach it at all. An explicit allowlist,
 *    off by default, lets those origins through and nothing else.
 *
 * 2. openUiResources. A ui:// resource is static HTML that carries no data, so
 *    a host may prefetch it before a person's token exists. In bearer mode a
 *    resources/read for a ui:// URI may then run without a token; every other
 *    request is still refused.
 */

const handles: HttpHandle[] = [];
afterAll(async () => {
  await Promise.all(handles.map((h) => h.close()));
});

function server(): McpServer {
  const s = new McpServer({ name: "kit-test", version: "0.0.0" });
  s.registerResource(
    "View",
    "ui://acme/board/v1",
    { mimeType: "text/html;profile=mcp-app" },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "text/html;profile=mcp-app", text: "<!doctype html>" }],
    }),
  );
  s.registerResource("Data", "acme://secret", { mimeType: "application/json" }, async (uri) => ({
    contents: [{ uri: uri.href, text: "{}" }],
  }));
  return s;
}

async function start(opts: Partial<HttpTransportOptions> = {}) {
  const buildServer = opts.buildServer ?? (() => server());
  const handle = await runHttp({
    serverName: "kit-test",
    httpAuth: "bearer",
    httpPort: 0,
    httpHost: "127.0.0.1",
    ...opts,
    buildServer,
  });
  handles.push(handle);
  return `http://127.0.0.1:${handle.port}`;
}

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

function rpc(method: string, id = 1, params?: Record<string, unknown>) {
  return { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) };
}

const PING = JSON.stringify(rpc("ping"));

describe("matchesDevOrigin", () => {
  const allow = ["*.dev.example.localhost"];

  it("matches a host under the pattern at any depth, http or https", () => {
    expect(matchesDevOrigin("https://platform.dev.example.localhost", allow)).toBe(true);
    expect(matchesDevOrigin("https://architecture.dev.example.localhost", allow)).toBe(true);
    expect(matchesDevOrigin("http://acc.dev.example.localhost:8443", allow)).toBe(true);
  });

  it("does not match the bare suffix, a lookalike or a suffix inside another domain", () => {
    expect(matchesDevOrigin("https://dev.example.localhost", allow)).toBe(false);
    expect(matchesDevOrigin("https://xdev.example.localhost", allow)).toBe(false);
    expect(matchesDevOrigin("https://a.dev.example.localhost.evil.example", allow)).toBe(false);
    expect(matchesDevOrigin("https://evil.example", allow)).toBe(false);
  });

  it("matches an exact host entry only exactly", () => {
    const exact = ["mcp-apps.dev.example.localhost"];
    expect(matchesDevOrigin("https://mcp-apps.dev.example.localhost", exact)).toBe(true);
    expect(matchesDevOrigin("https://x.mcp-apps.dev.example.localhost", exact)).toBe(false);
  });

  it("refuses an Origin that is not http(s), or not a URL at all", () => {
    expect(matchesDevOrigin("null", allow)).toBe(false);
    expect(matchesDevOrigin("file://a.dev.example.localhost", allow)).toBe(false);
    expect(matchesDevOrigin("javascript:alert(1)", allow)).toBe(false);
  });
});

describe("runHttp allowedDevOrigins (local mode)", () => {
  const allowedDevOrigins = ["*.dev.example.localhost"];

  it("lets a listed proxy origin through", async () => {
    const base = await start({ httpAuth: "local", allowedDevOrigins });
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...MCP_HEADERS, Origin: "https://platform.dev.example.localhost" },
      body: PING,
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"result"');
  });

  it("still 403s an unlisted origin", async () => {
    const buildServer = vi.fn(() => server());
    const base = await start({ httpAuth: "local", allowedDevOrigins, buildServer });
    for (const origin of [
      "https://evil.example",
      "https://dev.example.localhost.evil.example",
      "https://other.localhost",
    ]) {
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { ...MCP_HEADERS, Origin: origin },
        body: PING,
      });
      expect(res.status, origin).toBe(403);
    }
    expect(buildServer).not.toHaveBeenCalled();
  });

  it("is off by default: a proxy origin is refused without the option", async () => {
    const base = await start({ httpAuth: "local" });
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...MCP_HEADERS, Origin: "https://platform.dev.example.localhost" },
      body: PING,
    });
    expect(res.status).toBe(403);
  });

  it("refuses at startup an entry that is not under .localhost, or a bare wildcard", async () => {
    for (const bad of ["*", "*.example.com", "https://evil.example", "*.localhost.evil.example"]) {
      await expect(
        runHttp({
          serverName: "kit-test",
          httpAuth: "local",
          httpPort: 0,
          allowedDevOrigins: [bad],
          buildServer: () => server(),
        }),
        bad,
      ).rejects.toThrow(/allowedDevOrigins/);
    }
  });

  it("leaves bearer mode unaffected: no Origin filter, and a token is still required", async () => {
    const buildServer = vi.fn(() => server());
    const base = await start({ allowedDevOrigins, buildServer });
    const foreign = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        Origin: "https://copilotstudio.example",
        Authorization: "Bearer t",
      },
      body: PING,
    });
    expect(foreign.status).toBe(200);
    const listedNoToken = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...MCP_HEADERS, Origin: "https://platform.dev.example.localhost" },
      body: PING,
    });
    expect(listedNoToken.status).toBe(401);
  });
});

describe("runHttp openUiResources (bearer mode)", () => {
  const readUi = rpc("resources/read", 1, { uri: "ui://acme/board/v1" });

  it("serves a ui:// resources/read without a bearer, building the server with no token", async () => {
    const seen: Array<string | undefined> = [];
    const base = await start({
      openUiResources: true,
      buildServer: (perRequest) => {
        seen.push(perRequest.bearerToken);
        return server();
      },
    });
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify(readUi),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("text/html;profile=mcp-app");
    expect(seen).toEqual([undefined]);
  });

  it("still 401s a resources/read for any other scheme", async () => {
    const buildServer = vi.fn(() => server());
    const base = await start({ openUiResources: true, buildServer });
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify(rpc("resources/read", 1, { uri: "acme://secret" })),
    });
    expect(res.status).toBe(401);
    expect(buildServer).not.toHaveBeenCalled();
  });

  it("still 401s tools/call, and a batch that mixes an open read with anything else", async () => {
    const buildServer = vi.fn(() => server());
    const base = await start({ openUiResources: true, buildServer });
    const call = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify(rpc("tools/call", 1, { name: "x", arguments: {} })),
    });
    expect(call.status).toBe(401);
    const batch = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify([readUi, rpc("tools/call", 2, { name: "x" })]),
    });
    expect(batch.status).toBe(401);
    expect(buildServer).not.toHaveBeenCalled();
  });

  it("is off by default: a ui:// read without a bearer is refused", async () => {
    const base = await start();
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify(readUi),
    });
    expect(res.status).toBe(401);
  });

  it("does not treat a uri that only contains ui:// as open", async () => {
    const base = await start({ openUiResources: true });
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify(rpc("resources/read", 1, { uri: "acme://x?next=ui://y" })),
    });
    expect(res.status).toBe(401);
  });
});
