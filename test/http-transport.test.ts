import { request as httpRequest } from "node:http";
import { afterAll, describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  runHttp,
  type HttpHandle,
  type HttpTransportOptions,
} from "../src/transport/http.js";

const handles: HttpHandle[] = [];
afterAll(async () => {
  await Promise.all(handles.map((h) => h.close()));
});

function server(): McpServer {
  return new McpServer({ name: "kit-test", version: "0.0.0" });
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

// Ported from a server's transport/auth hardening suite, re-targeted at the
// kit API (http-auth.test.ts, hardening-auth.test.ts).
describe("runHttp", () => {
  it("serves /healthz without auth in every mode", async () => {
    const base = await start();
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("404s everything but /mcp and /healthz", async () => {
    const base = await start();
    expect((await fetch(`${base}/other`, { method: "POST" })).status).toBe(404);
  });

  it("405s non-POST on /mcp (stateless: no GET resumption, no DELETE teardown)", async () => {
    const base = await start();
    expect((await fetch(`${base}/mcp`)).status).toBe(405);
    expect((await fetch(`${base}/mcp`, { method: "DELETE" })).status).toBe(405);
  });

  it("bearer mode 401s a missing token with the server's realm and never builds a server", async () => {
    const buildServer = vi.fn(() => server());
    const base = await start({ buildServer });
    const res = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe('Bearer realm="kit-test"');
    expect(buildServer).not.toHaveBeenCalled();
  });

  it("bearer mode hands the caller's token to buildServer per request", async () => {
    const seen: (string | undefined)[] = [];
    const base = await start({
      buildServer: (perRequest) => {
        seen.push(perRequest.bearerToken);
        return server();
      },
    });
    await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer token-abc",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(seen).toEqual(["token-abc"]);
  });

  it("local mode rejects a cross-origin Origin header (DNS-rebinding defence)", async () => {
    const base = await start({ httpAuth: "local" });
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Origin: "https://evil.example" },
      body: "{}",
    });
    expect(res.status).toBe(403);
  });

  it("local mode allows loopback Origins", async () => {
    const base = await start({ httpAuth: "local" });
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Origin: "http://localhost:5173",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(res.status).not.toBe(403);
  });

  it("bearer mode does not Origin-filter (hosted callers send their own Origin)", async () => {
    const base = await start();
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Origin: "https://copilotstudio.example", Authorization: "Bearer t" },
      body: "{}",
    });
    expect(res.status).not.toBe(403);
  });

  it("local mode binds loopback regardless of httpHost", async () => {
    const handle = await runHttp({
      serverName: "kit-test",
      httpAuth: "local",
      httpPort: 0,
      httpHost: "0.0.0.0",
      buildServer: () => server(),
    });
    handles.push(handle);
    // Reachable on loopback; the bind host was forced to 127.0.0.1 so this is
    // the only interface serving it.
    const res = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
    expect(res.status).toBe(200);
  });

  it("a throwing buildServer answers 500 without crashing the process", async () => {
    const base = await start({
      buildServer: () => {
        throw new Error("boom");
      },
    });
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer t" },
      body: "{}",
    });
    expect(res.status).toBe(500);
    // And the server still serves afterwards.
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });
});

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

function rpc(method: string, id = 1, params?: Record<string, unknown>) {
  return { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) };
}

/** POSTs a body with no Content-Length (chunked), so only the stream count can catch it. */
function postChunked(
  base: string,
  chunks: string[],
): Promise<{ status: number; body: string } | { error: string }> {
  return new Promise((resolve) => {
    const url = new URL(`${base}/mcp`);
    const req = httpRequest(
      {
        host: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "POST",
        headers: { ...MCP_HEADERS, Authorization: "Bearer t", "Transfer-Encoding": "chunked" },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", (err) => resolve({ error: err.message }));
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

describe("runHttp body cap", () => {
  it("defaults to 1 MiB", () => {
    expect(DEFAULT_MAX_BODY_BYTES).toBe(1024 * 1024);
  });

  it("413s a declared Content-Length over the default cap with a JSON-RPC error, never building a server", async () => {
    const buildServer = vi.fn(() => server());
    const base = await start({ buildServer });
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: "Bearer t" },
      body: "x".repeat(DEFAULT_MAX_BODY_BYTES + 1),
    });
    expect(res.status).toBe(413);
    const body = (await res.json()) as {
      jsonrpc: string;
      error: { code: number; message: string };
    };
    expect(body.jsonrpc).toBe("2.0");
    expect(body.error.code).toBe(-32000);
    expect(body.error.message).toContain(String(DEFAULT_MAX_BODY_BYTES));
    // Refused on the declared length, before the body was counted.
    expect(body.error.message).toMatch(/^Declared Content-Length \d+ exceeds/);
    expect(buildServer).not.toHaveBeenCalled();
  });

  it("accepts a body just under the cap and hands it to the SDK", async () => {
    const base = await start({ maxBodyBytes: 4096 });
    const msg = rpc("ping");
    const pad = 4096 - JSON.stringify(msg).length - 2;
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: "Bearer t" },
      body: JSON.stringify(msg) + " ".repeat(pad),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"result"');
  });

  it("counts a chunked body as it streams and 413s once it passes the cap", async () => {
    const buildServer = vi.fn(() => server());
    const base = await start({ buildServer, maxBodyBytes: 1024 });
    const out = await postChunked(
      base,
      Array.from({ length: 8 }, () => "y".repeat(512)),
    );
    expect(out).toMatchObject({ status: 413 });
    if ("body" in out) {
      const err = JSON.parse(out.body).error as { code: number; message: string };
      expect(err.code).toBe(-32000);
      expect(err.message).toBe("Request body exceeds the 1024-byte limit.");
    }
    expect(buildServer).not.toHaveBeenCalled();
  });

  it("a chunked body under the cap is parsed by the kit and answered by the SDK", async () => {
    const base = await start({ maxBodyBytes: 1024 });
    const json = JSON.stringify(rpc("ping"));
    const out = await postChunked(base, [json.slice(0, 10), json.slice(10)]);
    expect(out).toMatchObject({ status: 200 });
    if ("body" in out) expect(out.body).toContain('"result"');
  });

  it("400s invalid JSON with a JSON-RPC parse error", async () => {
    const base = await start();
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: "Bearer t" },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32700);
  });
});

describe("runHttp openMethods", () => {
  const OPEN = ["initialize", "notifications/initialized", "tools/list", "ping"] as const;

  it("lets a listed method through without a bearer, building the server with no token", async () => {
    const seen: Array<{ bearerToken?: string; requestId: string }> = [];
    const base = await start({
      openMethods: OPEN,
      buildServer: (perRequest) => {
        seen.push(perRequest);
        return server();
      },
    });
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify(rpc("ping")),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"result"');
    // The kit added the frozen request headers; still no bearerToken.
    expect(seen).toEqual([{ requestId: expect.any(String), headers: expect.any(Object) }]);
  });

  it("still 401s every other method without a bearer", async () => {
    const buildServer = vi.fn(() => server());
    const base = await start({ openMethods: OPEN, buildServer });
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify(rpc("tools/call", 1, { name: "x", arguments: {} })),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe('Bearer realm="kit-test"');
    expect(buildServer).not.toHaveBeenCalled();
  });

  it("401s a batch unless every message in it is open", async () => {
    const buildServer = vi.fn(() => server());
    const base = await start({ openMethods: OPEN, buildServer });
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify([rpc("ping", 1), rpc("tools/call", 2, { name: "x" })]),
    });
    expect(res.status).toBe(401);
    expect(buildServer).not.toHaveBeenCalled();
  });

  it("is empty by default: a listed-elsewhere method still needs a bearer", async () => {
    const buildServer = vi.fn(() => server());
    const base = await start({ buildServer });
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify(rpc("ping")),
    });
    expect(res.status).toBe(401);
    expect(buildServer).not.toHaveBeenCalled();
  });

  it("a bearer still reaches every method when openMethods is set", async () => {
    const seen: (string | undefined)[] = [];
    const base = await start({
      openMethods: OPEN,
      buildServer: (perRequest) => {
        seen.push(perRequest.bearerToken);
        return server();
      },
    });
    await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: "Bearer tok" },
      body: JSON.stringify(rpc("tools/list")),
    });
    expect(seen).toEqual(["tok"]);
  });
});
