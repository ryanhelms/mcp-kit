import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestOAuthToken } from "../src/auth/oauth.js";
import { TokenStore, refreshLockTimings, type StoredTokens } from "../src/auth/tokenStore.js";
import { AuthRequiredError } from "../src/util/errors.js";

/*
 * A rotated grant that the vendor hands back after the caller's
 * bound (refreshTimeoutMs, plus the same again as grace) must not be lost.
 * The vendor has already spent the old refresh token, so dropping the late
 * grant signs the person out, and sending the old token again cannot work.
 *
 * Deterministic: setTimeout and setInterval are faked (the store's bound and
 * grace, the late window, the lock's renewal); the clock stays real, because
 * the lock compares Date.now() with real file mtimes. The vendor's answer is
 * a promise the test settles by hand.
 */

const TIMEOUT = 40;
const LATE = 1_000;

const dirs: string[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "kit-late-grant-"));
  dirs.push(d);
  return d;
}

const expiring = (): StoredTokens => ({
  accessToken: "at-1",
  refreshToken: "rt-1",
  expiresAt: Date.now() + 30_000, // inside the refresh window
  scope: "data:read",
  obtainedAt: Date.now(),
});

const LATE_GRANT = { access_token: "at-late", refresh_token: "rt-late", expires_in: 3600 };

/** A vendor whose answers the test releases: one deferred per call. */
function vendor() {
  const sent: string[] = [];
  const answers: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
  const refreshGrant = vi.fn(
    (current: StoredTokens) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        sent.push(current.refreshToken);
        answers.push({ resolve: resolve as (v: unknown) => void, reject });
      }),
  );
  return { sent, answers, refreshGrant };
}

function store(dir: string, refreshGrant: ReturnType<typeof vendor>["refreshGrant"]) {
  return new TokenStore({
    dir,
    refreshGrant,
    crossProcessLock: { refreshTimeoutMs: TIMEOUT, lateGrantMs: LATE },
  });
}

const onDisk = (dir: string) => new TokenStore({ dir, refreshGrant: async () => ({}) }).load();
const lockHeld = (dir: string) => existsSync(join(dir, "refresh.lock"));

/** Settles a promise into a value the test can inspect, without an unhandled rejection. */
const settle = <T>(p: Promise<T>) =>
  p.then(
    (value) => ({ ok: true as const, value }),
    (error: Error) => ({ ok: false as const, error: error.message }),
  );

/** Lets the store's own awaits (lock files, the vendor's answer) run. */
const flush = async () => {
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0);
};

describe("a grant that arrives after the caller's bound", () => {
  it("regression guard (passes on main too): within the grace, the caller gets it", async () => {
    const dir = tempDir();
    const v = vendor();
    const s = store(dir, v.refreshGrant);
    s.save(expiring());
    const call = settle(s.getAccessToken());
    await vi.advanceTimersByTimeAsync(TIMEOUT + 10); // aborted, inside the grace
    v.answers[0]!.resolve(LATE_GRANT);
    expect(await call).toEqual({ ok: true, value: "at-late" });
    expect(onDisk(dir)?.refreshToken).toBe("rt-late");
  });

  it("after timeout plus grace: the caller is told, the grant is saved when it lands, and the next call uses it", async () => {
    const dir = tempDir();
    const v = vendor();
    const s = store(dir, v.refreshGrant);
    s.save(expiring());
    const first = settle(s.getAccessToken());
    await vi.advanceTimersByTimeAsync(2 * TIMEOUT + 1);
    // The caller is not kept waiting past its bound.
    expect(await first).toMatchObject({ ok: false, error: expect.stringMatching(/timed out/) });

    v.answers[0]!.resolve(LATE_GRANT); // the vendor's answer lands late
    await flush();
    expect(onDisk(dir)?.refreshToken).toBe("rt-late");
    expect(lockHeld(dir)).toBe(false);

    expect(await settle(s.getAccessToken())).toEqual({ ok: true, value: "at-late" });
    expect(v.sent).toEqual(["rt-1"]); // the spent token was never sent again
  });

  it("a second caller while the late answer is pending waits for it, never sending the spent token", async () => {
    const dir = tempDir();
    const v = vendor();
    const s = store(dir, v.refreshGrant);
    s.save(expiring());
    const first = settle(s.getAccessToken());
    await vi.advanceTimersByTimeAsync(2 * TIMEOUT + 1);
    expect((await first).ok).toBe(false);

    const second = settle(s.getAccessToken());
    await vi.advanceTimersByTimeAsync(TIMEOUT); // well inside the late window
    expect(v.sent).toEqual(["rt-1"]);
    v.answers[0]!.resolve(LATE_GRANT);
    expect(await second).toEqual({ ok: true, value: "at-late" });
    expect(v.sent).toEqual(["rt-1"]);
  });

  it("a late grant whose save fails is held in memory under the lock, and a waiting caller gets it", async () => {
    const dir = tempDir();
    const v = vendor();
    const s = store(dir, v.refreshGrant);
    s.save(expiring());
    const real = s.save.bind(s);
    const first = settle(s.getAccessToken());
    await vi.advanceTimersByTimeAsync(2 * TIMEOUT + 1);
    expect((await first).ok).toBe(false);

    const second = settle(s.getAccessToken());
    await flush();
    // Every write of the late grant fails (a full disk).
    vi.spyOn(s, "save").mockImplementation(() => {
      throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    });
    v.answers[0]!.resolve(LATE_GRANT);
    await flush();
    expect(await Promise.race([second, Promise.resolve("still waiting")])).toEqual({
      ok: true,
      value: "at-late",
    });
    expect(v.sent).toEqual(["rt-1"]);
    expect(lockHeld(dir)).toBe(true); // kept until the grant is written

    vi.mocked(s.save).mockImplementation(real);
    expect(await settle(s.getAccessToken())).toEqual({ ok: true, value: "at-late" });
    expect(onDisk(dir)?.refreshToken).toBe("rt-late");
    expect(lockHeld(dir)).toBe(false);
  });

  it("another process waits on the lock while the late answer is pending, then reads the grant", async () => {
    const dir = tempDir();
    const a = vendor();
    const b = vendor();
    const sa = store(dir, a.refreshGrant);
    sa.save(expiring());
    const first = settle(sa.getAccessToken());
    await vi.advanceTimersByTimeAsync(2 * TIMEOUT + 1);
    expect((await first).ok).toBe(false);
    expect(lockHeld(dir)).toBe(true); // kept while the answer may still land

    // A second store on the same directory stands in for another process.
    const sb = store(dir, b.refreshGrant);
    const other = settle(sb.getAccessToken());
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    expect(b.sent).toEqual([]); // it did not refresh with the spent rt-1

    a.answers[0]!.resolve(LATE_GRANT);
    await flush();
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(50);
      expect(await Promise.race([other, Promise.resolve("pending")])).not.toBe("pending");
    });
    expect(await other).toEqual({ ok: true, value: "at-late" });
    expect(b.sent).toEqual([]);
  });

  it("an answer that never arrives: the lock is let go after the late window, and nothing is left pending", async () => {
    const dir = tempDir();
    const v = vendor();
    const s = store(dir, v.refreshGrant);
    s.save(expiring());
    const first = settle(s.getAccessToken());
    await vi.advanceTimersByTimeAsync(2 * TIMEOUT + 1);
    expect((await first).ok).toBe(false);
    expect(lockHeld(dir)).toBe(true);

    await vi.advanceTimersByTimeAsync(LATE);
    await flush();
    expect(lockHeld(dir)).toBe(false); // not held forever
    expect(vi.getTimerCount()).toBe(0); // no timer or renewal left behind

    // Nothing came back, so the stored token is the only one there is.
    const next = settle(s.getAccessToken());
    await flush();
    expect(v.sent).toEqual(["rt-1", "rt-1"]);
    v.answers[1]!.resolve({ access_token: "at-2", refresh_token: "rt-2", expires_in: 3600 });
    expect(await next).toEqual({ ok: true, value: "at-2" });
  });

  it("regression guard (passes on main too): a request that fails after the bound lets go at once", async () => {
    const dir = tempDir();
    const v = vendor();
    const s = store(dir, v.refreshGrant);
    s.save(expiring());
    const first = settle(s.getAccessToken());
    await vi.advanceTimersByTimeAsync(2 * TIMEOUT + 1);
    expect((await first).ok).toBe(false);

    v.answers[0]!.reject(new Error("aborted"));
    await flush();
    expect(lockHeld(dir)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(onDisk(dir)?.refreshToken).toBe("rt-1");
  });

  it("regression guard (passes on main too): a late answer that is not a usable grant is dropped", async () => {
    const dir = tempDir();
    const v = vendor();
    const s = store(dir, v.refreshGrant);
    s.save(expiring());
    const first = settle(s.getAccessToken());
    await vi.advanceTimersByTimeAsync(2 * TIMEOUT + 1);
    expect((await first).ok).toBe(false);

    v.answers[0]!.resolve({ access_token: "" });
    await flush();
    expect(lockHeld(dir)).toBe(false);
    expect(onDisk(dir)?.refreshToken).toBe("rt-1");
  });

  it("a second caller waits no longer than its own deadline, and never sends the spent token", async () => {
    const dir = tempDir();
    const v = vendor();
    const s = store(dir, v.refreshGrant);
    s.save(expiring());
    const first = settle(s.getAccessToken());
    await vi.advanceTimersByTimeAsync(2 * TIMEOUT + 1);
    expect((await first).ok).toBe(false);

    const second = settle(s.getAccessToken());
    await vi.advanceTimersByTimeAsync(2 * TIMEOUT + 1); // its own deadline, far inside the window
    expect(await second).toMatchObject({
      ok: false,
      error: expect.stringMatching(/still waiting for the vendor's answer/),
    });
    expect(v.sent).toEqual(["rt-1"]);
    v.answers[0]!.resolve(LATE_GRANT);
    await flush();
    expect(await settle(s.getAccessToken())).toEqual({ ok: true, value: "at-late" });
  });

  it("signing out during the late window: the late grant is never written or kept", async () => {
    const dir = tempDir();
    const v = vendor();
    const s = store(dir, v.refreshGrant);
    s.save(expiring());
    const first = settle(s.getAccessToken());
    await vi.advanceTimersByTimeAsync(2 * TIMEOUT + 1);
    expect((await first).ok).toBe(false);
    s.clear(); // the person signs out
    v.answers[0]!.resolve(LATE_GRANT);
    await flush();
    expect(onDisk(dir)).toBeNull();
    expect(lockHeld(dir)).toBe(false);
    await expect(s.getAccessToken()).rejects.toBeInstanceOf(AuthRequiredError);
  });

  it("signing out while an ordinary refresh is in flight: its grant is not written either", async () => {
    const dir = tempDir();
    const v = vendor();
    const s = store(dir, v.refreshGrant);
    s.save(expiring());
    const call = settle(s.getAccessToken());
    await flush();
    s.clear();
    v.answers[0]!.resolve(LATE_GRANT); // inside the caller's bound
    expect(await call).toMatchObject({ ok: false, error: expect.stringMatching(/signed out/) });
    expect(onDisk(dir)).toBeNull();
  });

  it("the late window's timer does not keep the process alive", async () => {
    const dir = tempDir();
    const v = vendor();
    const s = store(dir, v.refreshGrant);
    s.save(expiring());
    const timers: Array<{ ms: number | undefined; t: { hasRef?: () => boolean } }> = [];
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      const t = real(fn, ms) as unknown as { hasRef?: () => boolean };
      timers.push({ ms, t });
      return t;
    }) as typeof setTimeout);
    try {
      const first = settle(s.getAccessToken());
      await vi.advanceTimersByTimeAsync(2 * TIMEOUT + 1);
      expect((await first).ok).toBe(false);
      const windowTimer = timers.find((x) => x.ms === LATE);
      expect(windowTimer?.t.hasRef?.()).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("the servers' real wiring: requestOAuthToken with a fetch that honours abort", () => {
  /** A token endpoint whose answer the test releases, and which aborts as a real fetch does. */
  function endpoint() {
    const sent: string[] = [];
    const pending: Array<{ answer: (body: unknown) => void; signal?: AbortSignal | null }> = [];
    const fetchImpl = ((_url: string, init: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        sent.push(new URLSearchParams(String(init.body)).get("refresh_token") ?? "");
        const signal = init.signal;
        if (signal?.aborted) return reject(signal.reason);
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        pending.push({
          answer: (body) =>
            resolve(
              new Response(JSON.stringify(body), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              }),
            ),
          signal,
        });
      })) as unknown as typeof fetch;
    // The shape a typical server uses.
    const refreshGrant = (current: StoredTokens, ctx?: { signal?: AbortSignal }) =>
      requestOAuthToken(
        "https://vendor.test/oauth/token",
        { grant_type: "refresh_token", refresh_token: current.refreshToken },
        "client",
        "secret",
        fetchImpl,
        "Vendor",
        { ...(ctx?.signal ? { signal: ctx.signal } : {}) },
      );
    return { sent, pending, refreshGrant };
  }

  it("the request is not aborted at the caller's deadline, and its late grant is kept", async () => {
    const dir = tempDir();
    const e = endpoint();
    const s = new TokenStore({
      dir,
      refreshGrant: e.refreshGrant,
      crossProcessLock: { refreshTimeoutMs: TIMEOUT, lateGrantMs: LATE },
    });
    s.save(expiring());
    const first = settle(s.getAccessToken());
    await vi.advanceTimersByTimeAsync(2 * TIMEOUT + 1);
    expect(await first).toMatchObject({ ok: false, error: expect.stringMatching(/timed out/) });
    expect(e.pending[0]!.signal?.aborted).toBe(false); // still running

    e.pending[0]!.answer(LATE_GRANT);
    await vi.waitFor(() => expect(onDisk(dir)?.refreshToken).toBe("rt-late"));
    expect(await settle(s.getAccessToken())).toEqual({ ok: true, value: "at-late" });
    expect(e.sent).toEqual(["rt-1"]);
  });

  it("with no answer, the request is aborted when the late window ends, and the lock let go", async () => {
    const dir = tempDir();
    const e = endpoint();
    const s = new TokenStore({
      dir,
      refreshGrant: e.refreshGrant,
      crossProcessLock: { refreshTimeoutMs: TIMEOUT, lateGrantMs: LATE },
    });
    s.save(expiring());
    const first = settle(s.getAccessToken());
    await vi.advanceTimersByTimeAsync(2 * TIMEOUT + 1);
    expect((await first).ok).toBe(false);
    // The window opened at 2 x TIMEOUT; the clock is 1 ms past that.
    await vi.advanceTimersByTimeAsync(LATE - 2);
    expect(e.pending[0]!.signal?.aborted).toBe(false); // still running inside the window
    await vi.advanceTimersByTimeAsync(2);
    await flush();
    expect(e.pending[0]!.signal?.aborted).toBe(true);
    expect(lockHeld(dir)).toBe(false);
  });
});

describe("the lock wait covers a whole bounded refresh", () => {
  it("is derived from the bounds, or the late window is cut to a wait the server set", () => {
    expect(refreshLockTimings({})).toEqual({
      refreshTimeoutMs: 10_000,
      lateGrantMs: 20_000,
      lockWaitMs: 45_000,
    });
    const long = refreshLockTimings({ refreshTimeoutMs: 15_000 });
    expect(long.lockWaitMs).toBeGreaterThan(2 * 15_000 + long.lateGrantMs);
    expect(refreshLockTimings({ refreshTimeoutMs: 10_000, timeoutMs: 30_000 })).toEqual({
      refreshTimeoutMs: 10_000,
      lateGrantMs: 7_000,
      lockWaitMs: 30_000,
    });
    expect(refreshLockTimings({ refreshTimeoutMs: 20_000, timeoutMs: 30_000 }).lateGrantMs).toBe(0);
  });

  it("another process outwaits a holder whose late answer takes longer than the lock's default wait", async () => {
    vi.useRealTimers(); // the waiter polls the lock in real time
    const dir = tempDir();
    // staleMs 1 s: the lock's own default wait would be 1.5 s. The stale age
    // is kept well above the renewal interval (250 ms) so a busy machine does
    // not let B take the lock over as stale.
    const opts = { refreshTimeoutMs: 100, lateGrantMs: 3_000, staleMs: 1_000 };
    let answer!: (v: unknown) => void;
    const a = new TokenStore({
      dir,
      refreshGrant: () => new Promise((resolve) => (answer = resolve)) as never,
      crossProcessLock: opts,
    });
    const bCalls: string[] = [];
    const b = new TokenStore({
      dir,
      refreshGrant: async (current: StoredTokens) => {
        bCalls.push(current.refreshToken);
        return { access_token: "at-b", refresh_token: "rt-b", expires_in: 3600 };
      },
      crossProcessLock: opts,
    });
    a.save(expiring());
    await expect(a.getAccessToken()).rejects.toThrow(/timed out/);
    const other = settle(b.getAccessToken());
    await new Promise((r) => setTimeout(r, 2_000)); // past the 1.5 s default wait
    answer(LATE_GRANT);
    expect(await other).toEqual({ ok: true, value: "at-late" });
    expect(bCalls).toEqual([]);
  });
});

describe("a refresh still pending is not an auth failure", () => {
  async function pendingErrorClass() {
    const errors = (await import("../src/util/errors.js")) as Record<string, unknown>;
    return errors.TokenRefreshPendingError as (abstract new (...a: never[]) => Error) | undefined;
  }

  it("the first caller at its deadline, and a second caller in the window, get a retryable non-auth error", async () => {
    const Pending = await pendingErrorClass();
    expect(Pending).toBeDefined();
    const dir = tempDir();
    const v = vendor();
    const s = store(dir, v.refreshGrant);
    s.save(expiring());
    const first = s.getAccessToken().then(
      () => null,
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(2 * TIMEOUT + 1);
    const firstError = (await first) as Error;
    const second = s.getAccessToken().then(
      () => null,
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(2 * TIMEOUT + 1);
    const secondError = (await second) as Error;
    for (const e of [firstError, secondError]) {
      expect(e).toBeInstanceOf(Pending!);
      expect(e).not.toBeInstanceOf(AuthRequiredError);
      expect(e.message).not.toMatch(/not authenticated/i);
    }
    v.answers[0]!.resolve(LATE_GRANT);
    await flush();
    expect(await settle(s.getAccessToken())).toEqual({ ok: true, value: "at-late" });
  });

  it("regression guard (passes on main too): a refresh the vendor rejected is still AuthRequiredError", async () => {
    const dir = tempDir();
    const v = vendor();
    const s = store(dir, v.refreshGrant);
    s.save(expiring());
    const call = s.getAccessToken().then(
      () => null,
      (e: unknown) => e,
    );
    await flush();
    v.answers[0]!.reject(new Error("invalid_grant"));
    expect(await call).toBeInstanceOf(AuthRequiredError);
  });
});
