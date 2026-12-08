import { setTimeout as delay } from "node:timers/promises";
import { abortable } from "../util/cancellation.js";
import { McpKitError } from "../util/errors.js";
import { log } from "../util/logger.js";
import { currentRequestId } from "../util/requestContext.js";
import { retryAfterMs, type RateLimit, type RateLimitReader } from "./rate-limit.js";

/**
 * The vendor client policy, written once: bounded retries with
 * exponential backoff, a CAPPED Retry-After (an uncapped multi-hour value
 * must fail fast, not hold a tool call open), a per-attempt AbortSignal
 * timeout, no in-server retry of 429 in bearer mode where the caller owns
 * the budget (`retryRateLimited: false`), and rate-limit capture on every
 * response including failures — a 429 is the most informative thing a vendor
 * ever says about the budget.
 *
 * The kit stops at the final Response: status→error mapping and body parsing
 * stay vendor-side, because their messages and hints are vendor English.
 */

export class KitHttpError extends McpKitError {
  readonly status: number;
  readonly url: string;
  readonly kind: "retry-after-too-long" | "rate-limited" | "timeout" | "budget-exhausted";

  constructor(
    kind: KitHttpError["kind"],
    message: string,
    status: number,
    url: string,
    hint?: string,
  ) {
    super(message, hint);
    this.name = "KitHttpError";
    this.kind = kind;
    this.status = status;
    this.url = url;
  }
}

/** Budget ownership stays with the host. The key is an opaque bucket identity,
 * not a token; provider and account buckets may apply simultaneously. */
export interface RateBudgetScope {
  kind: "provider" | "account";
  key: string;
}

export interface PolicyOptions {
  budgetScopes?: readonly RateBudgetScope[];
  /** Host atomically admits ALL named buckets before every upstream attempt,
   * including retries. False refuses without making the request. */
  beforeAttempt?: (input: {
    attempt: number;
    scopes: readonly Readonly<RateBudgetScope>[];
    signal: AbortSignal;
  }) => Promise<boolean>;
  fetchImpl?: typeof fetch;
  /** Injectable for tests to avoid real backoff waits. */
  sleep?: (ms: number) => Promise<void>;
  /** Bounded retries for retryable statuses. */
  maxRetries?: number;
  retryableStatus?: ReadonlySet<number>;
  /** Cap on any single retry wait; a vendor asking for more fails fast. */
  maxRetryDelayMs?: number;
  /** Per-attempt deadline enforced with AbortSignal. */
  timeoutMs?: number;
  /**
   * false = never retry a 429 in-process: in bearer mode the budget is
   * the caller's, and burning the client deadline on in-server waits returns
   * a timeout instead of the vendor's own rate-limit answer. Other retryable
   * statuses (502/503/504) still retry.
   */
  retryRateLimited?: boolean;
  /** Return final 429 for structured vendor mapping instead of legacy KitHttpError. */
  returnRateLimitedResponse?: boolean;
  /** Vendor header reader; the captured value is handed to onRateLimit. */
  rateLimitFrom?: RateLimitReader;
  onRateLimit?: (rateLimit: RateLimit) => void;
  vendorLabel?: string;
  /**
   * Forward the current request id upstream under this header name, so
   * a vendor-side trace can be joined to the caller's request (Graph uses
   * `client-request-id`). Off by default: the name is the vendor's, and a
   * header a vendor does not expect is not free. Never overwrites a header
   * the vendor client set itself (compared case-insensitively), and sends
   * nothing outside a request.
   */
  requestIdHeader?: string;
}

function withRequestIdHeader(
  headers: Record<string, string> | undefined,
  name: string | undefined,
): Record<string, string> | undefined {
  const id = name === undefined ? undefined : currentRequestId();
  if (name === undefined || id === undefined) return headers;
  const lower = name.toLowerCase();
  if (Object.keys(headers ?? {}).some((k) => k.toLowerCase() === lower)) return headers;
  return { ...headers, [name]: id };
}

const DEFAULTS = {
  maxRetries: 3,
  retryableStatus: new Set([429, 502, 503, 504]),
  maxRetryDelayMs: 30_000,
  timeoutMs: 30_000,
  retryRateLimited: true,
} as const;

function retryDelay(
  res: Response,
  attempt: number,
  cap: number,
): { wait: number; capped: boolean; requested: number | undefined } {
  const requested = retryAfterMs(res.headers.get("Retry-After"));
  if (requested !== undefined) {
    return { wait: Math.min(requested, cap), capped: requested > cap, requested };
  }
  return { wait: Math.min(500 * 2 ** attempt, cap), capped: false, requested: undefined };
}

export interface PolicyRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  /**
   * Already-serialized body, or undefined. A FormData (a multipart upload)
   * passes to fetch untouched, which sets its own boundary.
   */
  body?: string | FormData | undefined;
  /** Caller cancellation, shared by every retry and wait. */
  signal?: AbortSignal;
}

/**
 * Executes one logical request under the policy and returns the final
 * Response (ok or not — mapping is the vendor's job). Throws KitHttpError for
 * policy-owned failures, including exhausted host admission: a Retry-After beyond the cap, a 429 after
 * retries are exhausted (or immediately when retryRateLimited is false and
 * the vendor asked nothing better), and a timed-out attempt.
 */
export async function fetchWithPolicy(
  req: PolicyRequest,
  opts: PolicyOptions = {},
): Promise<Response> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => delay(ms, undefined, { signal: req.signal }));
  const maxRetries = opts.maxRetries ?? DEFAULTS.maxRetries;
  const retryable = opts.retryableStatus ?? DEFAULTS.retryableStatus;
  const cap = opts.maxRetryDelayMs ?? DEFAULTS.maxRetryDelayMs;
  const timeoutMs = opts.timeoutMs ?? DEFAULTS.timeoutMs;
  const retryRateLimited = opts.retryRateLimited ?? DEFAULTS.retryRateLimited;
  if (
    !Number.isSafeInteger(maxRetries) ||
    maxRetries < 0 ||
    maxRetries > 100 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2_147_483_647 ||
    !Number.isSafeInteger(cap) ||
    cap < 0 ||
    cap > 2_147_483_647
  )
    throw new RangeError("Invalid retry or timeout budget");
  const vendor = opts.vendorLabel ?? "The vendor";
  const headers = withRequestIdHeader(req.headers && { ...req.headers }, opts.requestIdHeader);

  const scopes = Object.freeze(
    (opts.budgetScopes ?? []).map((scope) => {
      if (!["provider", "account"].includes(scope.kind) || !scope.key || scope.key.length > 512)
        throw new Error("Invalid rate budget scope");
      return Object.freeze({ ...scope });
    }),
  );
  const beforeAttempt = opts.beforeAttempt;
  if (scopes.length && !beforeAttempt) throw new Error("Rate budget scopes require admission");
  let lastWait = 0;
  for (let attempt = 0; ; attempt++) {
    req.signal?.throwIfAborted();
    const controller = new AbortController();
    const signal = req.signal
      ? AbortSignal.any([req.signal, controller.signal])
      : controller.signal;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      if (beforeAttempt && !(await abortable(beforeAttempt({ attempt, scopes, signal }), signal)))
        throw new KitHttpError("budget-exhausted", "The request budget is exhausted.", 0, req.url);
      signal.throwIfAborted();
      res = await abortable(
        fetchImpl(req.url, {
          method: req.method ?? "GET",
          headers,
          body: req.body,
          signal,
        }),
        signal,
      );
    } catch (err) {
      req.signal?.throwIfAborted();
      if (controller.signal.aborted) {
        throw new KitHttpError(
          "timeout",
          `${vendor} did not answer within ${timeoutMs / 1000}s for ${req.url}.`,
          0,
          req.url,
          "The request was aborted client-side. Retry; if it persists the vendor is slow or unreachable.",
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }

    /* Before the status is considered, so a 429 updates the budget too. */
    const rateLimit = opts.rateLimitFrom?.(res.headers);
    if (rateLimit !== undefined) opts.onRateLimit?.(rateLimit);

    if (res.ok) return res;

    const retryableHere = retryable.has(res.status) && (res.status !== 429 || retryRateLimited);
    if (retryableHere && attempt < maxRetries) {
      const { wait, capped, requested } = retryDelay(res, attempt, cap);
      if (capped) {
        // Honouring a multi-hour Retry-After would hold the tool call open
        // long past any client timeout. Surface the real wait instead.
        throw new KitHttpError(
          "retry-after-too-long",
          `${vendor} asked to wait longer than ${cap / 1000}s before retrying ${req.url}.`,
          res.status,
          req.url,
          `Retry this call manually after about ${Math.ceil((requested ?? 0) / 1000)}s.`,
        );
      }
      lastWait = wait;
      log.debug(`${vendor} ${res.status}, retrying`, { url: req.url, attempt, waitMs: wait });
      if (req.signal) await abortable(sleep(wait), req.signal);
      else await sleep(wait);
      continue;
    }
    if (res.status === 429 && !opts.returnRateLimitedResponse) {
      const waitHint = Math.ceil((retryAfterMs(res.headers.get("Retry-After")) ?? lastWait) / 1000);
      throw new KitHttpError(
        "rate-limited",
        retryRateLimited
          ? `${vendor} rate limit hit and ${maxRetries} retries exhausted for ${req.url}.`
          : `${vendor} rate limit hit for ${req.url} (no in-server retry in this mode).`,
        429,
        req.url,
        `Wait roughly ${waitHint || 5}s before retrying this tool.`,
      );
    }
    return res;
  }
}
