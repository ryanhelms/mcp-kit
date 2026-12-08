import type { PolicyOptions, RateBudgetScope } from "./policy.js";

/**
 * An in-process token-bucket limiter for `fetchWithPolicy`'s `beforeAttempt`
 * hook. It is the kit's one concrete admission policy, for a server
 * whose vendor publishes a request rate but sends only `Retry-After` when it is
 * broken (Notion: about 3 requests per second per connection). Pacing before
 * the request is cheaper than learning the limit from a 429.
 *
 * Scope: one process. It holds no shared state, no leases and no fairness
 * between callers beyond arrival order. A host running several replicas
 * against one vendor budget still needs a distributed limiter of its own
 * (`docs/coverage-budgets.md`).
 *
 * Each budget scope (`kind:key`) gets its own bucket. An attempt is admitted
 * only when every named bucket has a token. A bucket may go negative: each
 * waiting caller reserves its token at once and sleeps until the bucket has
 * refilled to cover it, so callers are served in arrival order at the
 * configured rate. A caller whose wait would exceed `maxWaitMs` is refused
 * (`false`, which `fetchWithPolicy` reports as `budget-exhausted`) and charged
 * nothing. A caller cancelled while waiting gets its reservation back.
 */

export interface TokenBucketLimit {
  /** Sustained rate: tokens added per second. Finite and > 0. */
  ratePerSecond: number;
  /** Bucket size: how many attempts may start at once from idle. Integer ≥ 1. */
  burst: number;
}

export interface TokenBucketLimiterOptions extends TokenBucketLimit {
  /**
   * The longest an attempt may wait for admission, in ms. Beyond it the
   * attempt is refused rather than queued. 0 never waits. The wait counts
   * against the attempt's own timeout in `fetchWithPolicy`.
   */
  maxWaitMs: number;
  /**
   * A different limit for some scopes. Return `undefined` to use the default
   * above, or `null` to leave that scope unlimited (for example, limit
   * accounts but not the provider as a whole).
   */
  limitFor?: (scope: Readonly<RateBudgetScope>) => TokenBucketLimit | null | undefined;
  /**
   * Upper bound on idle buckets kept in memory. When it is passed, buckets
   * that have refilled completely are dropped (a full bucket is the same as a
   * new one). Default 10,000.
   */
  maxBuckets?: number;
}

export type BeforeAttempt = NonNullable<PolicyOptions["beforeAttempt"]>;

export interface TokenBucketLimiter {
  /** Pass as `fetchWithPolicy`'s `beforeAttempt`, with `budgetScopes`. */
  readonly beforeAttempt: BeforeAttempt;
}

interface Bucket {
  limit: TokenBucketLimit;
  tokens: number;
  updatedAt: number;
}

const MAX_TIMER_MS = 2_147_483_647;

function validLimit(limit: TokenBucketLimit, what: string): TokenBucketLimit {
  if (
    typeof limit.ratePerSecond !== "number" ||
    !Number.isFinite(limit.ratePerSecond) ||
    limit.ratePerSecond <= 0 ||
    !Number.isSafeInteger(limit.burst) ||
    limit.burst < 1
  ) {
    throw new RangeError(`Invalid token-bucket limit for ${what}`);
  }
  return { ratePerSecond: limit.ratePerSecond, burst: limit.burst };
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function createTokenBucketLimiter(opts: TokenBucketLimiterOptions): TokenBucketLimiter {
  const fallback = validLimit(opts, "the default");
  const maxWaitMs = opts.maxWaitMs;
  if (!Number.isSafeInteger(maxWaitMs) || maxWaitMs < 0 || maxWaitMs > MAX_TIMER_MS) {
    throw new RangeError("Invalid token-bucket maxWaitMs");
  }
  const maxBuckets = opts.maxBuckets ?? 10_000;
  if (!Number.isSafeInteger(maxBuckets) || maxBuckets < 1) {
    throw new RangeError("Invalid token-bucket maxBuckets");
  }
  const buckets = new Map<string, Bucket>();

  function refill(bucket: Bucket, now: number): void {
    const elapsed = Math.max(0, now - bucket.updatedAt);
    bucket.tokens = Math.min(
      bucket.limit.burst,
      bucket.tokens + (elapsed * bucket.limit.ratePerSecond) / 1000,
    );
    bucket.updatedAt = now;
  }

  function prune(now: number): void {
    if (buckets.size < maxBuckets) return;
    for (const [key, bucket] of buckets) {
      refill(bucket, now);
      if (bucket.tokens >= bucket.limit.burst) buckets.delete(key);
    }
  }

  function bucketFor(scope: Readonly<RateBudgetScope>, now: number): Bucket | null {
    const id = `${scope.kind}:${scope.key}`;
    const existing = buckets.get(id);
    if (existing) return existing;
    const chosen = opts.limitFor?.(scope);
    if (chosen === null) return null;
    const limit = chosen === undefined ? fallback : validLimit(chosen, id);
    // Prune before inserting, so the new bucket is never the one dropped.
    prune(now);
    const bucket: Bucket = { limit, tokens: limit.burst, updatedAt: now };
    buckets.set(id, bucket);
    return bucket;
  }

  const beforeAttempt: BeforeAttempt = async ({ scopes, signal }) => {
    signal.throwIfAborted();
    const now = Date.now();
    const charged: Bucket[] = [];
    const seen = new Set<Bucket>();
    for (const scope of scopes) {
      const bucket = bucketFor(scope, now);
      if (!bucket || seen.has(bucket)) continue;
      seen.add(bucket);
      charged.push(bucket);
    }
    // Wait = time until the emptiest bucket has one token for this attempt.
    let waitMs = 0;
    for (const bucket of charged) {
      refill(bucket, now);
      const deficit = 1 - bucket.tokens;
      if (deficit > 0) {
        waitMs = Math.max(waitMs, Math.ceil((deficit * 1000) / bucket.limit.ratePerSecond));
      }
    }
    if (waitMs > maxWaitMs) return false;
    // Reserve in every bucket at once, so concurrent callers queue behind us.
    for (const bucket of charged) bucket.tokens -= 1;
    if (waitMs === 0) return true;
    try {
      await wait(waitMs, signal);
    } catch (err) {
      // Cancelled: hand the reservation back, or later callers wait for a
      // request that was never sent.
      const at = Date.now();
      for (const bucket of charged) {
        refill(bucket, at);
        bucket.tokens = Math.min(bucket.limit.burst, bucket.tokens + 1);
      }
      throw err;
    }
    return true;
  };

  return Object.freeze({ beforeAttempt });
}
