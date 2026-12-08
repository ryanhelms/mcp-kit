import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { RequestTokenSource } from "../src/auth/tokenSource.js";
import { fetchWithPolicy } from "../src/client/policy.js";
import { createPrimitives, registerAll } from "../src/primitives/index.js";
import { runHttp, type HttpHandle } from "../src/transport/http.js";
import { fileAuditWriter } from "../src/util/audit.js";
import { log, setLogLevel } from "../src/util/logger.js";
import {
  currentRequestId,
  requestIdFrom,
  requestIdHeader,
  withRequestId,
} from "../src/util/requestContext.js";
import {
  acmeCtx,
  acmeProfile,
  bareServer,
  cleanupDirs,
  MCP_HEADERS,
  type Upstream,
} from "./helpers.js";

/*
 * A server should log what ties a call to the host request that made it.
 * A host may send `x-request-id` on every MCP call; the kit accepts it, mints one
 * when it is absent or unsafe, echoes it, and stamps it on every log line and
 * audit entry written while that request is in flight.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const handles: HttpHandle[] = [];
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(handles.map((h) => h.close()));
});
afterEach(() => {
  vi.restoreAllMocks();
  setLogLevel("info");
  cleanupDirs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Every JSON line written to stderr from now on. */
function captureLogs(): Array<Record<string, unknown>> {
  const lines: Array<Record<string, unknown>> = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    for (const line of String(chunk).split("\n").filter(Boolean)) {
      try {
        lines.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // not one of ours
      }
    }
    return true;
  });
  return lines;
}

describe("requestIdFrom", () => {
  it.each(["test-123", "a.b:c_d-e", "x".repeat(128)])("keeps a plain token: %s", (id) => {
    expect(requestIdFrom(id)).toBe(id);
  });

  it.each([
    ["empty", ""],
    ["a newline that could forge a log line", 'abc\n{"level":"error"}'],
    ["a space", "a b"],
    ["over 128 characters", "x".repeat(129)],
    ["absent", undefined],
  ])("mints a uuid for %s", (_label, id) => {
    expect(requestIdFrom(id)).toMatch(UUID);
  });

  it("takes the first of a repeated header", () => {
    expect(requestIdFrom(["first", "second"])).toBe("first");
  });
});

describe("request context", () => {
  it("is undefined outside a request and set inside one, across awaits", async () => {
    expect(currentRequestId()).toBeUndefined();
    expect(requestIdHeader()).toEqual({});
    await withRequestId("rid-1", async () => {
      await new Promise((r) => setTimeout(r, 5));
      expect(currentRequestId()).toBe("rid-1");
      expect(requestIdHeader()).toEqual({ "x-request-id": "rid-1" });
    });
    expect(currentRequestId()).toBeUndefined();
  });

  it("stamps requestId on every log line inside a request, and on none outside", () => {
    const lines = captureLogs();
    log.info("outside");
    withRequestId("rid-2", () => log.warn("inside", { extra: 1 }));
    expect(lines).toHaveLength(2);
    expect(lines[0]).not.toHaveProperty("requestId");
    expect(lines[1]).toMatchObject({ message: "inside", requestId: "rid-2", extra: 1 });
  });

  it("stamps requestId on a write audit entry", () => {
    const dir = mkdtempSync(join(tmpdir(), "kit-rid-"));
    dirs.push(dir);
    const write = fileAuditWriter(dir);
    const entry = {
      timestamp: "t",
      tool: "acme_call_write",
      projectId: "p",
      actor: "a",
      params: {},
    };
    withRequestId("rid-audit", () => write(entry));
    write(entry);
    const [inside, outside] = readFileSync(join(dir, "audit.log"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(inside).toMatchObject({ requestId: "rid-audit", tool: "acme_call_write" });
    expect(outside).not.toHaveProperty("requestId");
  });
});

describe("fetchWithPolicy requestIdHeader", () => {
  function recorder() {
    const sent: Array<Record<string, string> | undefined> = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push(init?.headers as Record<string, string> | undefined);
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    return { sent, fetchImpl };
  }

  it("forwards the current request id under the vendor's header name", async () => {
    const { sent, fetchImpl } = recorder();
    await withRequestId("rid-up", () =>
      fetchWithPolicy(
        { url: "https://vendor.example/x", headers: { Authorization: "Bearer t" } },
        { fetchImpl, requestIdHeader: "client-request-id" },
      ),
    );
    expect(sent[0]).toEqual({ Authorization: "Bearer t", "client-request-id": "rid-up" });
  });

  it("sends nothing extra outside a request, or when no header name is set", async () => {
    const { sent, fetchImpl } = recorder();
    await fetchWithPolicy(
      { url: "https://vendor.example/x", headers: {} },
      { fetchImpl, requestIdHeader: "client-request-id" },
    );
    await withRequestId("rid-off", () =>
      fetchWithPolicy({ url: "https://vendor.example/x", headers: {} }, { fetchImpl }),
    );
    expect(sent).toEqual([{}, {}]);
  });

  it("never overwrites a header the vendor client set itself", async () => {
    const { sent, fetchImpl } = recorder();
    await withRequestId("rid-mine", () =>
      fetchWithPolicy(
        { url: "https://vendor.example/x", headers: { "Client-Request-Id": "explicit" } },
        { fetchImpl, requestIdHeader: "client-request-id" },
      ),
    );
    expect(sent[0]).toEqual({ "Client-Request-Id": "explicit" });
  });
});

describe("runHttp request ids", () => {
  const profile = acmeProfile();

  async function start() {
    const upstream: Upstream[] = [];
    const seenIds: Array<string | undefined> = [];
    const perRequest: Array<{ requestId?: string }> = [];
    // The profile's request hook records the id the tool sees mid-call, which
    // is what proves the context survives the SDK's dispatch.
    const traced = {
      ...profile,
      executeHooks: (ctx: Parameters<typeof profile.executeHooks>[0]) => {
        const hooks = profile.executeHooks(ctx);
        return {
          ...hooks,
          request: async (...args: Parameters<typeof hooks.request>) => {
            await new Promise((r) => setTimeout(r, 5));
            seenIds.push(currentRequestId());
            return hooks.request(...args);
          },
        };
      },
    };
    // createPrimitives closes over the profile it is given, so the traced one
    // must be the one it sees.
    const tools = createPrimitives(traced, { auditActor: async () => "tester" });
    const handle = await runHttp({
      serverName: "acme-test",
      httpAuth: "bearer",
      httpPort: 0,
      httpHost: "127.0.0.1",
      buildServer: (req) => {
        perRequest.push({ ...(req.requestId === undefined ? {} : { requestId: req.requestId }) });
        const server = bareServer();
        registerAll(server, acmeCtx(new RequestTokenSource(req.bearerToken ?? ""), upstream), {
          tools,
          profile: traced,
          auditActor: async () => "tester",
        });
        return server;
      },
    });
    handles.push(handle);
    return { base: `http://127.0.0.1:${handle.port}`, seenIds, perRequest };
  }

  const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });

  it("echoes a caller's x-request-id and hands it to buildServer", async () => {
    const { base, perRequest } = await start();
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: "Bearer t", "X-Request-Id": "test-123" },
      body: ping,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-request-id")).toBe("test-123");
    expect(perRequest).toEqual([{ requestId: "test-123" }]);
  });

  it("mints one when the header is absent or unsafe, and echoes that", async () => {
    const { base } = await start();
    const absent = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: "Bearer t" },
      body: ping,
    });
    const unsafe = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: "Bearer t", "X-Request-Id": "has space" },
      body: ping,
    });
    expect(absent.headers.get("x-request-id")).toMatch(UUID);
    expect(unsafe.headers.get("x-request-id")).toMatch(UUID);
  });

  it("echoes the id on a refused request too", async () => {
    const { base } = await start();
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...MCP_HEADERS, "X-Request-Id": "refused-1" },
      body: ping,
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("x-request-id")).toBe("refused-1");
  });

  it("logs one line per tool call, read or failed, carrying the request id", async () => {
    const { base } = await start();
    const c = new Client({ name: "caller", version: "1" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: "Bearer t", "X-Request-Id": "test-123" } },
      }),
    );
    const lines = captureLogs();
    await c.callTool({
      name: "acme_call",
      arguments: { endpoint_id: "issues.list", project_id: "p1" },
    });
    await c.callTool({ name: "acme_call", arguments: { endpoint_id: "nope.nope" } });
    vi.restoreAllMocks();
    await c.close();
    const calls = lines.filter((l) => l.message === "tool call");
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ tool: "acme_call", ok: true, requestId: "test-123" });
    expect(calls[1]).toMatchObject({ tool: "acme_call", ok: false, requestId: "test-123" });
    for (const line of calls) expect(typeof line.durationMs).toBe("number");
  });

  it("keeps concurrent requests' ids apart inside the tool", async () => {
    const { base, seenIds } = await start();
    const ids = Array.from({ length: 8 }, (_, i) => `rid-${i}`);
    await Promise.all(
      ids.map((id, i) =>
        fetch(`${base}/mcp`, {
          method: "POST",
          headers: { ...MCP_HEADERS, Authorization: "Bearer t", "X-Request-Id": id },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: i,
            method: "tools/call",
            params: {
              name: "acme_call",
              arguments: { endpoint_id: "issues.list", project_id: "p1" },
            },
          }),
        }).then((r) => r.text()),
      ),
    );
    expect([...seenIds].sort()).toEqual([...ids].sort());
  });
});
