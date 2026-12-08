import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTokenBucketLimiter } from "../src/client/limiter.js";
import { fetchWithPolicy, type RateBudgetScope } from "../src/client/policy.js";

const account = (key: string): RateBudgetScope => ({ kind: "account", key });

function admit(
  limiter: ReturnType<typeof createTokenBucketLimiter>,
  scopes: readonly RateBudgetScope[],
  signal: AbortSignal = new AbortController().signal,
): Promise<boolean> {
  return limiter.beforeAttempt({ attempt: 0, scopes, signal });
}

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("createTokenBucketLimiter", () => {
  it("paces fetchWithPolicy to the configured rate", async () => {
    const limiter = createTokenBucketLimiter({ ratePerSecond: 3, burst: 1, maxWaitMs: 10_000 });
    const sentAt: number[] = [];
    const fetchImpl = vi.fn(async () => {
      sentAt.push(Date.now());
      return new Response("{}");
    });
    const calls = Array.from({ length: 7 }, () =>
      fetchWithPolicy(
        { url: "https://api.notion.example/v1/search" },
        { fetchImpl, budgetScopes: [account("conn-1")], beforeAttempt: limiter.beforeAttempt },
      ),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all(calls);
    expect(sentAt).toHaveLength(7);
    // One every 1000/3 ms: 0, 334, 667, 1000, 1334, 1667, 2000.
    for (let i = 1; i < sentAt.length; i++) {
      expect(sentAt[i]! - sentAt[i - 1]!).toBeGreaterThanOrEqual(333);
      expect(sentAt[i]! - sentAt[i - 1]!).toBeLessThanOrEqual(334);
    }
    expect(sentAt.at(-1)).toBe(2_000);
    // Six requests in any one-second window would break a 3 rps limit with burst 1;
    // at most rate + burst = 4 may start inside [t, t+1000].
    for (const t of sentAt) {
      expect(sentAt.filter((s) => s >= t && s <= t + 1_000).length).toBeLessThanOrEqual(4);
    }
  });

  it("admits a burst at once, then waits", async () => {
    const limiter = createTokenBucketLimiter({ ratePerSecond: 2, burst: 3, maxWaitMs: 10_000 });
    const at: number[] = [];
    const all = Array.from({ length: 4 }, () =>
      admit(limiter, [account("a")]).then((ok) => {
        expect(ok).toBe(true);
        at.push(Date.now());
      }),
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await Promise.all(all);
    expect(at).toEqual([0, 0, 0, 500]);
  });

  it("keeps a separate bucket per scope", async () => {
    const limiter = createTokenBucketLimiter({ ratePerSecond: 1, burst: 1, maxWaitMs: 0 });
    await expect(admit(limiter, [account("a")])).resolves.toBe(true);
    await expect(admit(limiter, [account("b")])).resolves.toBe(true);
    await expect(admit(limiter, [{ kind: "provider", key: "a" }])).resolves.toBe(true);
    // Same bucket again: no wait allowed, so refused.
    await expect(admit(limiter, [account("a")])).resolves.toBe(false);
  });

  it("admits every named bucket atomically, waiting for the slowest", async () => {
    const limiter = createTokenBucketLimiter({ ratePerSecond: 1, burst: 1, maxWaitMs: 5_000 });
    const provider: RateBudgetScope = { kind: "provider", key: "notion" };
    await admit(limiter, [provider]);
    const p = admit(limiter, [account("a"), provider]);
    await vi.advanceTimersByTimeAsync(999);
    let done = false;
    void p.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(p).resolves.toBe(true);
    // The account bucket was charged too.
    await expect(
      createTokenBucketLimiter({ ratePerSecond: 1, burst: 1, maxWaitMs: 0 }).beforeAttempt({
        attempt: 0,
        scopes: [account("a")],
        signal: new AbortController().signal,
      }),
    ).resolves.toBe(true);
    const refused = createTokenBucketLimiter({ ratePerSecond: 1, burst: 1, maxWaitMs: 0 });
    await admit(refused, [account("a")]);
    await expect(admit(refused, [account("a"), provider])).resolves.toBe(false);
    // A refusal charges nothing: the provider bucket is still full.
    await expect(admit(refused, [provider])).resolves.toBe(true);
  });

  it("refuses beyond maxWaitMs, which fetchWithPolicy reports as budget-exhausted", async () => {
    const limiter = createTokenBucketLimiter({ ratePerSecond: 1, burst: 1, maxWaitMs: 1_500 });
    const fetchImpl = vi.fn(async () => new Response("{}"));
    const opts = {
      fetchImpl,
      budgetScopes: [account("a")],
      beforeAttempt: limiter.beforeAttempt,
    };
    const first = fetchWithPolicy({ url: "https://v.example/1" }, opts);
    const second = fetchWithPolicy({ url: "https://v.example/2" }, opts); // waits 1000
    const third = fetchWithPolicy({ url: "https://v.example/3" }, opts); // would wait 2000
    const thirdResult = third.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all([first, second]);
    expect(await thirdResult).toMatchObject({ kind: "budget-exhausted" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("releases a cancelled reservation so it does not delay later callers", async () => {
    const limiter = createTokenBucketLimiter({ ratePerSecond: 1, burst: 1, maxWaitMs: 5_000 });
    await admit(limiter, [account("a")]);
    const controller = new AbortController();
    const cancelled = admit(limiter, [account("a")], controller.signal).catch((e: unknown) => e);
    controller.abort();
    expect(await cancelled).toBeInstanceOf(Error);
    const at: number[] = [];
    const next = admit(limiter, [account("a")]).then(() => at.push(Date.now()));
    await vi.advanceTimersByTimeAsync(5_000);
    await next;
    expect(at).toEqual([1_000]);
  });

  it("rejects at once when the signal is already aborted", async () => {
    const limiter = createTokenBucketLimiter({ ratePerSecond: 1, burst: 1, maxWaitMs: 5_000 });
    const controller = new AbortController();
    controller.abort();
    await expect(admit(limiter, [account("a")], controller.signal)).rejects.toBeDefined();
    // Nothing was charged.
    await expect(
      createTokenBucketLimiter({ ratePerSecond: 1, burst: 1, maxWaitMs: 0 }).beforeAttempt({
        attempt: 0,
        scopes: [account("a")],
        signal: new AbortController().signal,
      }),
    ).resolves.toBe(true);
    await expect(admit(limiter, [account("a")])).resolves.toBe(true);
  });

  it("admits a call with no scopes without waiting", async () => {
    const limiter = createTokenBucketLimiter({ ratePerSecond: 1, burst: 1, maxWaitMs: 0 });
    for (let i = 0; i < 5; i++) await expect(admit(limiter, [])).resolves.toBe(true);
  });

  it("takes a per-scope limit, and null leaves a scope unlimited", async () => {
    const limiter = createTokenBucketLimiter({
      ratePerSecond: 1,
      burst: 1,
      maxWaitMs: 0,
      limitFor: (scope) =>
        scope.kind === "provider"
          ? null
          : scope.key === "big"
            ? { ratePerSecond: 10, burst: 5 }
            : undefined,
    });
    for (let i = 0; i < 5; i++) await expect(admit(limiter, [account("big")])).resolves.toBe(true);
    await expect(admit(limiter, [account("big")])).resolves.toBe(false);
    for (let i = 0; i < 5; i++)
      await expect(admit(limiter, [{ kind: "provider", key: "p" }])).resolves.toBe(true);
    await expect(admit(limiter, [account("small")])).resolves.toBe(true);
    await expect(admit(limiter, [account("small")])).resolves.toBe(false);
  });

  it.each([
    { ratePerSecond: 0, burst: 1, maxWaitMs: 0 },
    { ratePerSecond: Infinity, burst: 1, maxWaitMs: 0 },
    { ratePerSecond: 1, burst: 0.5, maxWaitMs: 0 },
    { ratePerSecond: 1, burst: 1, maxWaitMs: -1 },
    { ratePerSecond: 1, burst: 1, maxWaitMs: 2_147_483_648 },
  ])("rejects an invalid configuration %j", (config) => {
    expect(() => createTokenBucketLimiter(config)).toThrow(RangeError);
  });
});
