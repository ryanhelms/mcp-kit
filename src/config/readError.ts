import { KitHttpError } from "../client/policy.js";
import { McpKitError } from "../util/errors.js";
import type { ConfigFailureReason } from "./contract.js";

/*
 * One typed failure for a configuration read, and the one
 * place a raw SDK or network error becomes a reason. A raw error's message is
 * never copied: an SDK message can carry a URL, a header or a token, so the
 * detail is built only from a status code or an error code.
 */

export type ConfigReadSource = "app-configuration" | "key-vault" | "redis";

export class ConfigReadError extends McpKitError {
  readonly source: ConfigReadSource;
  readonly reason: ConfigFailureReason;
  /** A status or error code. Never a value, a token or an SDK message. */
  readonly detail: string | undefined;

  constructor(source: ConfigReadSource, reason: ConfigFailureReason, detail?: string) {
    super(`Configuration read from ${source} failed: ${reason}${detail ? ` (${detail})` : ""}.`);
    this.name = "ConfigReadError";
    this.source = source;
    this.reason = reason;
    this.detail = detail;
  }
}

/** Thrown inside a deadline when it expires. */
class DeadlineExpired extends Error {
  constructor() {
    super("deadline expired");
    this.name = "DeadlineExpired";
  }
}

const CREDENTIAL_ERRORS = new Set([
  "CredentialUnavailableError",
  "AuthenticationError",
  "AggregateAuthenticationError",
  "StaticTokenCredentialError",
]);

/** Maps any error a read can raise onto a failure reason, with a safe detail. */
export function classifyReadError(source: ConfigReadSource, err: unknown): ConfigReadError {
  if (err instanceof ConfigReadError) return err;
  if (err instanceof DeadlineExpired) return new ConfigReadError(source, "timeout");
  // The kit's own HTTP policy: a timed-out attempt, or a rate limit it would
  // not wait out inside the deadline.
  if (err instanceof KitHttpError) {
    return new ConfigReadError(
      source,
      err.kind === "timeout" ? "timeout" : "unreachable",
      err.kind,
    );
  }
  const e = (err ?? {}) as { name?: unknown; statusCode?: unknown; code?: unknown };
  const name = typeof e.name === "string" ? e.name : "";
  if (name === "AbortError") return new ConfigReadError(source, "timeout");
  if (CREDENTIAL_ERRORS.has(name)) return new ConfigReadError(source, "unauthorized", name);
  if (typeof e.statusCode === "number") {
    const detail = `HTTP ${e.statusCode}`;
    if (e.statusCode === 401 || e.statusCode === 403) {
      return new ConfigReadError(source, "unauthorized", detail);
    }
    if (e.statusCode === 404) return new ConfigReadError(source, "not-found", detail);
    if (e.statusCode === 408 || e.statusCode === 504) {
      return new ConfigReadError(source, "timeout", detail);
    }
    return new ConfigReadError(source, "unreachable", detail);
  }
  const code =
    typeof e.code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(e.code) ? e.code : undefined;
  if (code === "ETIMEDOUT") return new ConfigReadError(source, "timeout", code);
  return new ConfigReadError(source, "unreachable", code);
}

/**
 * Runs `work` with a signal that aborts at `timeoutMs` or when `outer`
 * aborts, and rejects at that moment even if `work` ignores the signal. One
 * deadline covers everything `work` does.
 */
export async function withDeadline<T>(
  timeoutMs: number,
  outer: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onOuterAbort: (() => void) | undefined;
  const expired = new Promise<never>((_, reject) => {
    const fire = () => {
      controller.abort();
      reject(new DeadlineExpired());
    };
    timer = setTimeout(fire, timeoutMs);
    timer.unref?.();
    if (outer?.aborted) fire();
    else if (outer) {
      onOuterAbort = fire;
      outer.addEventListener("abort", fire, { once: true });
    }
  });
  try {
    return await Promise.race([work(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
    if (onOuterAbort) outer?.removeEventListener("abort", onOuterAbort);
    // The losing promise must not surface as an unhandled rejection.
    expired.catch(() => {});
  }
}
