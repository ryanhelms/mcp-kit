import { describe, expect, it } from "vitest";
import {
  createAppRateBudget,
  createTokenBucketLimiter,
  fetchWithPolicy,
  memoryCounterStore,
  type SharedCounterStore,
} from "../src/client/index.js";

const signal = new AbortController().signal;
const attempt = { attempt: 0, scopes: [], signal };

describe("createAppRateBudget", () => {
  it("with no store, admits exactly as the per-process limiter does", async () => {
    const limiter = createTokenBucketLimiter({ ratePerSecond: 1, burst: 1, maxWaitMs: 0 });
    const budget = createAppRateBudget({
      limit: 1,
      windowMs: 60_000,
      inner: limiter.beforeAttempt,
    });
    expect(budget.beforeAttempt).toBe(limiter.beforeAttempt);
    const none = createAppRateBudget({ limit: 1, windowMs: 60_000 });
    expect(await none.beforeAttempt(attempt)).toBe(true);
    expect(await none.beforeAttempt(attempt)).toBe(true);
  });

  it("refuses once the shared counter passes the app's limit, across replicas", async () => {
    const store = memoryCounterStore();
    const replicaA = createAppRateBudget({ store, limit: 3, windowMs: 60_000, now: () => 1000 });
    const replicaB = createAppRateBudget({ store, limit: 3, windowMs: 60_000, now: () => 1000 });
    const results = [
      await replicaA.beforeAttempt(attempt),
      await replicaB.beforeAttempt(attempt),
      await replicaA.beforeAttempt(attempt),
      await replicaB.beforeAttempt(attempt),
    ];
    expect(results).toEqual([true, true, true, false]);
  });

  it("a refused attempt is not charged, and a new window starts fresh", async () => {
    const store = memoryCounterStore();
    let now = 0;
    const budget = createAppRateBudget({
      store,
      limit: 2,
      windowMs: 1000,
      cost: 2,
      now: () => now,
    });
    expect(await budget.beforeAttempt(attempt)).toBe(true);
    expect(await budget.beforeAttempt(attempt)).toBe(false);
    now = 1500;
    expect(await budget.beforeAttempt(attempt)).toBe(true);
  });

  it("the per-process limiter runs first, and its refusal costs no shared points", async () => {
    const adds: number[] = [];
    const store: SharedCounterStore = {
      add: async (_key: string, amount: number) => {
        adds.push(amount);
        return 1;
      },
    };
    const budget = createAppRateBudget({
      store,
      limit: 10,
      windowMs: 1000,
      inner: async () => false,
    });
    expect(await budget.beforeAttempt(attempt)).toBe(false);
    expect(adds).toEqual([]);
  });

  it("a failing store admits by default and refuses when told to", async () => {
    const store: SharedCounterStore = {
      add: async () => {
        throw new Error("redis down");
      },
    };
    expect(
      await createAppRateBudget({ store, limit: 1, windowMs: 1000 }).beforeAttempt(attempt),
    ).toBe(true);
    expect(
      await createAppRateBudget({
        store,
        limit: 1,
        windowMs: 1000,
        onStoreError: "refuse",
      }).beforeAttempt(attempt),
    ).toBe(false);
  });

  it("plugs into fetchWithPolicy as beforeAttempt", async () => {
    const budget = createAppRateBudget({ store: memoryCounterStore(), limit: 1, windowMs: 60_000 });
    const fetchImpl = async () => new Response("{}", { status: 200 });
    await fetchWithPolicy(
      { url: "https://v.example" },
      { fetchImpl, beforeAttempt: budget.beforeAttempt },
    );
    await expect(
      fetchWithPolicy(
        { url: "https://v.example" },
        { fetchImpl, beforeAttempt: budget.beforeAttempt },
      ),
    ).rejects.toMatchObject({ kind: "budget-exhausted" });
  });
});
