import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  requireEnv,
  runHttp,
  type HttpHandle,
  type HttpTransportOptions,
  type ReadinessCheck,
} from "../src/transport/index.js";

/*
 * /healthz answered a constant, so a pod with no
 * client secret went Ready and served traffic. /healthz stays the cheap
 * liveness answer (restarting a pod does not fix its config); /readyz runs
 * the vendor's checks and answers 503 while any of them fails.
 */

const handles: HttpHandle[] = [];
afterAll(async () => {
  await Promise.all(handles.map((h) => h.close()));
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.KIT_READY_A;
  delete process.env.KIT_READY_B;
});

async function start(opts: Partial<HttpTransportOptions> = {}) {
  const buildServer = vi.fn(() => new McpServer({ name: "kit-test", version: "0.0.0" }));
  const handle = await runHttp({
    serverName: "kit-test",
    httpAuth: "bearer",
    httpPort: 0,
    httpHost: "127.0.0.1",
    buildServer,
    ...opts,
  });
  handles.push(handle);
  return { base: `http://127.0.0.1:${handle.port}`, buildServer };
}

async function probe(base: string) {
  const res = await fetch(`${base}/readyz`);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const ok: ReadinessCheck = () => ({ ok: true });
const fail =
  (detail: string): ReadinessCheck =>
  () => ({ ok: false, detail });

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

describe("/readyz", () => {
  it("is ready with no checks declared, and needs no bearer", async () => {
    const { base, buildServer } = await start();
    expect(await probe(base)).toEqual({ status: 200, body: { status: "ready", checks: {} } });
    expect(buildServer).not.toHaveBeenCalled();
  });

  it("is ready when every check passes, naming each", async () => {
    const { base } = await start({
      readiness: { config: ok, credential: async () => ({ ok: true }) },
    });
    expect(await probe(base)).toEqual({
      status: 200,
      body: { status: "ready", checks: { config: "ok", credential: "ok" } },
    });
  });

  it("503s while any check fails, without putting the detail in the body", async () => {
    const { base } = await start({
      readiness: { config: ok, credential: fail("FORMA_CLIENT_SECRET is not set") },
    });
    const res = await probe(base);
    expect(res).toEqual({
      status: 503,
      body: { status: "not_ready", checks: { config: "ok", credential: "fail" } },
    });
    expect(JSON.stringify(res.body)).not.toContain("FORMA_CLIENT_SECRET");
  });

  it("counts a throwing check, a rejecting check and a hanging check as failures", async () => {
    const { base } = await start({
      readinessTimeoutMs: 50,
      readiness: {
        throws: () => {
          throw new Error("boom");
        },
        rejects: () => Promise.reject(new Error("nope")),
        hangs: () => new Promise(() => undefined),
      },
    });
    const started = Date.now();
    const res = await probe(base);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(res).toEqual({
      status: 503,
      body: { status: "not_ready", checks: { throws: "fail", rejects: "fail", hangs: "fail" } },
    });
  });

  it("runs the checks on every probe, so a pod becomes Ready once its config is fixed", async () => {
    let configured = false;
    const { base } = await start({
      readiness: { config: () => (configured ? { ok: true } : { ok: false, detail: "unset" }) },
    });
    expect((await probe(base)).status).toBe(503);
    configured = true;
    expect((await probe(base)).status).toBe(200);
  });

  it("logs a check's detail when it starts failing and when it recovers, not on every probe", async () => {
    let healthy = false;
    const { base } = await start({
      readiness: {
        credential: () => (healthy ? { ok: true } : { ok: false, detail: "secret missing" }),
      },
    });
    const lines = captureLogs();
    await probe(base);
    await probe(base);
    await probe(base);
    healthy = true;
    await probe(base);
    await probe(base);
    vi.restoreAllMocks();
    const about = lines.filter((l) => l.check === "credential");
    expect(about).toEqual([
      expect.objectContaining({
        level: "warn",
        message: "readiness check failing",
        detail: "secret missing",
      }),
      expect.objectContaining({ level: "info", message: "readiness check passing" }),
    ]);
  });

  it("works in local mode too", async () => {
    const { base } = await start({ httpAuth: "local", readiness: { config: fail("x") } });
    expect((await probe(base)).status).toBe(503);
  });

  it("leaves /healthz a constant liveness answer even while not ready", async () => {
    const { base } = await start({ readiness: { config: fail("x") } });
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });
});

describe("requireEnv", () => {
  it("passes when every variable is set and non-blank", async () => {
    process.env.KIT_READY_A = "a";
    process.env.KIT_READY_B = "b";
    expect(await requireEnv("KIT_READY_A", "KIT_READY_B")()).toEqual({ ok: true });
  });

  it("fails naming the missing or blank variables, never a value", async () => {
    process.env.KIT_READY_A = "super-secret-value";
    process.env.KIT_READY_B = "   ";
    const result = await requireEnv("KIT_READY_A", "KIT_READY_B", "KIT_READY_C")();
    expect(result).toEqual({ ok: false, detail: "not set: KIT_READY_B, KIT_READY_C" });
    expect(JSON.stringify(result)).not.toContain("super-secret-value");
  });

  it("is read on every probe, not captured at construction", async () => {
    const check = requireEnv("KIT_READY_A");
    expect((await check()).ok).toBe(false);
    process.env.KIT_READY_A = "now";
    expect((await check()).ok).toBe(true);
  });
});
