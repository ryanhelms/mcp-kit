import { log } from "../util/logger.js";
import type { BeforeAttempt } from "./limiter.js";

/*
 * The app-wide rate budget. Some vendors meter the APP, not the
 * connection or the user: Atlassian allows 65,000 points an hour per app,
 * across every user and every replica. The per-process limiter
 * (createTokenBucketLimiter) cannot see the other replicas, so this hook
 * counts against a shared counter the server supplies (Redis, a database
 * row). The kit owns the admission logic; the server owns the store.
 *
 * With no store, the hook IS the per-process limiter (or admits everything
 * when there is none), so a server that sets nothing behaves as before.
 */

/** A counter shared by every replica. Implement it on Redis, a database row… */
export interface SharedCounterStore {
  /**
   * Adds `amount` (which may be negative, to refund) to the counter `key`
   * and returns the new total. Creates the counter at 0, expiring after
   * `ttlMs`, when it does not exist. Must be atomic across replicas
   * (Redis: INCRBY then PEXPIRE … NX).
   */
  add(key: string, amount: number, ttlMs: number): Promise<number>;
}

export interface AppRateBudgetOptions {
  /** The shared counter. Omit it and the budget is the per-process limiter alone. */
  store?: SharedCounterStore;
  /** Points per window for the whole app, e.g. 65,000. */
  limit: number;
  /** The window, e.g. 3,600,000 for an hour. Windows are fixed, aligned to the epoch. */
  windowMs: number;
  /** The points one attempt costs. Default 1. */
  cost?: number | ((input: Parameters<BeforeAttempt>[0]) => number);
  /** The counter's name. Default "app". Two apps sharing a store need two names. */
  key?: string;
  /** The per-process limiter, run first; its refusal costs no shared points. */
  inner?: BeforeAttempt;
  /** When the store fails: admit (default, the vendor's 429 is the backstop) or refuse. */
  onStoreError?: "admit" | "refuse";
  /** Injectable clock for tests. */
  now?: () => number;
}

export interface AppRateBudget {
  /** Pass as `fetchWithPolicy`'s (or VendorClient `policy`'s) `beforeAttempt`. */
  readonly beforeAttempt: BeforeAttempt;
}

const admitAll: BeforeAttempt = async () => true;

export function createAppRateBudget(opts: AppRateBudgetOptions): AppRateBudget {
  if (!Number.isFinite(opts.limit) || opts.limit <= 0)
    throw new RangeError("Invalid app budget limit");
  if (!Number.isSafeInteger(opts.windowMs) || opts.windowMs < 1)
    throw new RangeError("Invalid app budget window");
  const inner = opts.inner;
  const store = opts.store;
  if (!store) return Object.freeze({ beforeAttempt: inner ?? admitAll });

  const name = opts.key ?? "app";
  const now = opts.now ?? Date.now;
  const beforeAttempt: BeforeAttempt = async (input) => {
    if (inner && !(await inner(input))) return false;
    input.signal.throwIfAborted();
    const cost = typeof opts.cost === "function" ? opts.cost(input) : (opts.cost ?? 1);
    if (!Number.isFinite(cost) || cost < 0) throw new RangeError("Invalid app budget cost");
    if (cost === 0) return true;
    const window = Math.floor(now() / opts.windowMs);
    const key = `${name}:${window}`;
    try {
      const total = await store.add(key, cost, opts.windowMs);
      if (total <= opts.limit) return true;
      // Over: hand the points back, so a refused attempt costs nothing.
      await store.add(key, -cost, opts.windowMs).catch(() => undefined);
      return false;
    } catch (err) {
      log.warn("app rate budget store failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return (opts.onStoreError ?? "admit") === "admit";
    }
  };
  return Object.freeze({ beforeAttempt });
}

/** An in-memory SharedCounterStore: one process only. For tests and single-replica servers. */
export function memoryCounterStore(): SharedCounterStore {
  const counters = new Map<string, { value: number; expiresAt: number }>();
  return {
    async add(key, amount, ttlMs) {
      const at = Date.now();
      for (const [k, c] of counters) if (c.expiresAt <= at) counters.delete(k);
      const entry = counters.get(key) ?? { value: 0, expiresAt: at + ttlMs };
      entry.value += amount;
      counters.set(key, entry);
      return entry.value;
    },
  };
}
