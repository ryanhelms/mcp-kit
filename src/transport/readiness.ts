import { log } from "../util/logger.js";

/*
 * Readiness.
 *
 * /healthz answered a constant, so a pod deployed with no client secret went
 * Ready and served traffic it could only fail. Liveness and readiness are
 * different questions: restarting a pod does not fix its config, so /healthz
 * stays the cheap constant (liveness) and /readyz runs the vendor's checks
 * (readiness), answering 503 while any fails. The kit owns the endpoint and
 * the timeout; what "configured" means is the vendor's.
 */

export type ReadinessResult = { ok: true } | { ok: false; detail: string };

/**
 * One readiness check. It runs on every probe, so it must be cheap: read
 * config and local state, never call the vendor (a vendor outage must not
 * take every replica out of the Service at once). A throw or a rejection
 * counts as a failure.
 */
export type ReadinessCheck = () => ReadinessResult | Promise<ReadinessResult>;

/** The default {@link HttpTransportOptions.readinessTimeoutMs}: 2 s. */
export const DEFAULT_READINESS_TIMEOUT_MS = 2000;

export interface ReadinessReport {
  ready: boolean;
  /** Check name → "ok" | "fail". The detail is logged, not returned. */
  checks: Record<string, "ok" | "fail">;
}

async function runOne(check: ReadinessCheck, timeoutMs: number): Promise<ReadinessResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(check),
      new Promise<ReadinessResult>((resolve) => {
        timer = setTimeout(
          () => resolve({ ok: false, detail: `did not answer within ${timeoutMs}ms` }),
          timeoutMs,
        );
      }),
    ]);
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Runs the named checks in parallel. Logs a check's detail when it starts
 * failing and once when it recovers — not on every probe, which the kubelet
 * sends every few seconds.
 */
export function readinessProbe(
  checks: Readonly<Record<string, ReadinessCheck>>,
  timeoutMs: number = DEFAULT_READINESS_TIMEOUT_MS,
): () => Promise<ReadinessReport> {
  const last = new Map<string, boolean>();
  return async () => {
    const entries = Object.entries(checks);
    const results = await Promise.all(entries.map(([, check]) => runOne(check, timeoutMs)));
    const report: ReadinessReport = { ready: true, checks: {} };
    entries.forEach(([name], i) => {
      const result = results[i] ?? { ok: false, detail: "no result" };
      report.checks[name] = result.ok ? "ok" : "fail";
      if (!result.ok) report.ready = false;
      const was = last.get(name);
      if (!result.ok && was !== false) {
        log.warn("readiness check failing", { check: name, detail: result.detail });
      } else if (result.ok && was === false) {
        log.info("readiness check passing", { check: name });
      }
      last.set(name, result.ok);
    });
    return report;
  };
}

/**
 * A check that every named environment variable is set and non-blank — the
 * A readiness case: a client secret that Key Vault did not deliver. The detail names
 * the missing variables and never a value. It reads process.env on every
 * probe rather than once at construction.
 */
export function requireEnv(...names: string[]): ReadinessCheck {
  return () => {
    const missing = names.filter((name) => (process.env[name] ?? "").trim() === "");
    return missing.length === 0
      ? { ok: true }
      : { ok: false, detail: `not set: ${missing.join(", ")}` };
  };
}
