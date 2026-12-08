import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import * as lockModule from "../src/auth/refreshLock.js";
import { acquireFileLock, TokenStore, type StoredTokens } from "../src/auth/index.js";
import { setLogLevel } from "../src/util/logger.js";

/*
 * The cross-process refresh lock must be sound, because
 * Atlassian rotates the refresh token on every refresh and turns it on.
 *
 * 1. Two waiters that both see a stale lock: only one may take it over.
 * 2. A holder renews its lock while it works, a holder releases only a lock
 *    it still owns, and the token request has a timeout under the stale age.
 * 6. The default wait outlasts the default stale age.
 */

setLogLevel("error");
const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "kit-lock-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DIST_AUTH = pathToFileURL(join(import.meta.dirname, "..", "dist", "auth", "index.js")).href;

/** Old and new API alike: the release is a function, or a handle with release(). */
const releaseOf = async (held: unknown) =>
  typeof held === "function"
    ? (held as () => void)()
    : await (held as { release: () => Promise<void> | void }).release();

/** LOCK_RACE_ROUNDS raises the rounds, to give a racy lock more chances to fail. */
const ROUNDS = Number(process.env.LOCK_RACE_ROUNDS ?? 3);
const CHILDREN = 8;

describe("finding 1: a stale lock is taken over by exactly one waiter", () => {
  it("never lets two processes hold the lock at once", async () => {
    const dir = tempDir();
    const lock = join(dir, "refresh.lock");
    const journal = join(dir, "journal");
    const script = join(dir, "child.mjs");
    writeFileSync(
      script,
      `import { appendFileSync } from "node:fs";
const { acquireFileLock } = await import(${JSON.stringify(DIST_AUTH)});
const [lock, journal, go] = process.argv.slice(2);
while (Date.now() < Number(go)) {}
const held = await acquireFileLock(lock, { staleMs: 400, timeoutMs: 20000, pollMs: 1 });
appendFileSync(journal, "in " + process.pid + "\\n");
await new Promise((r) => setTimeout(r, 60));
appendFileSync(journal, "out " + process.pid + "\\n");
typeof held === "function" ? held() : await held.release();
`,
    );
    for (let round = 0; round < ROUNDS; round++) {
      // A crashed holder's lock: well past its stale age.
      writeFileSync(lock, "dead-owner");
      const old = new Date(Date.now() - 60_000);
      utimesSync(lock, old, old);
      const go = Date.now() + 600;
      const children = Array.from({ length: CHILDREN }, () =>
        spawn(process.execPath, [script, lock, journal, String(go)], { stdio: "ignore" }),
      );
      await Promise.all(children.map((c) => new Promise((r) => c.on("exit", r))));
    }
    const lines = readFileSync(journal, "utf8").trim().split("\n");
    expect(lines).toHaveLength(ROUNDS * CHILDREN * 2);
    let inside = 0;
    let most = 0;
    for (const line of lines) {
      inside += line.startsWith("in ") ? 1 : -1;
      most = Math.max(most, inside);
    }
    expect(most).toBe(1);
  }, 600_000);
});

describe("finding 2: renewal, owner-checked release, and a bounded token request", () => {
  it("renews a held lock, so a waiter never takes it over while the work runs", async () => {
    const path = join(tempDir(), "refresh.lock");
    const held = await acquireFileLock(path, { staleMs: 200, renewMs: 40 });
    let waiterGotIt = false;
    const waiter = acquireFileLock(path, { staleMs: 200, timeoutMs: 700, pollMs: 10 }).then((h) => {
      waiterGotIt = true;
      return h;
    });
    await sleep(600);
    expect(waiterGotIt).toBe(false);
    await releaseOf(held);
    await releaseOf(await waiter);
  });

  it("releases only a lock it still owns", async () => {
    const path = join(tempDir(), "refresh.lock");
    const held = await acquireFileLock(path);
    // Another process took the lock over and wrote its own.
    writeFileSync(path, "someone-else");
    await releaseOf(held);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("someone-else");
  });

  it("times the token request out under the stale age and frees the lock", async () => {
    const dir = tempDir();
    const store = new TokenStore({
      dir,
      refreshGrant: () => new Promise(() => undefined),
      // After the caller is told, the lock is kept for lateGrantMs
      // in case the vendor's answer still lands, then freed.
      crossProcessLock: { staleMs: 3000, refreshTimeoutMs: 50, lateGrantMs: 200 },
    });
    store.save({
      accessToken: "a",
      refreshToken: "r",
      expiresAt: Date.now() - 1,
      scope: "",
      obtainedAt: 0,
    } satisfies StoredTokens);
    const started = Date.now();
    await expect(store.getAccessToken()).rejects.toThrow(/timed out/i);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(existsSync(store.refreshLockPath())).toBe(true);
    for (let i = 0; i < 100 && existsSync(store.refreshLockPath()); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(existsSync(store.refreshLockPath())).toBe(false);
  }, 5_000);

  it("hands the token request an abort signal, fired when the late window ends", async () => {
    let signal: AbortSignal | undefined;
    const store = new TokenStore({
      dir: tempDir(),
      refreshGrant: (_current: StoredTokens, ctx?: { signal?: AbortSignal }) => {
        signal = ctx?.signal;
        return new Promise(() => undefined);
      },
      crossProcessLock: { refreshTimeoutMs: 30, lateGrantMs: 60 },
    });
    store.save({ accessToken: "a", refreshToken: "r", expiresAt: 0, scope: "", obtainedAt: 0 });
    await store.getAccessToken().catch(() => undefined);
    // The caller has been told; the request it sent still runs, since the
    // vendor may already have spent the old refresh token.
    expect(signal?.aborted).toBe(false);
    for (let i = 0; i < 100 && !signal?.aborted; i++) await new Promise((r) => setTimeout(r, 10));
    expect(signal?.aborted).toBe(true);
  });
});

describe("finding 6: the default wait outlasts the stale age", () => {
  it("exports defaults whose timeout is longer than the stale age", () => {
    const defaults = (lockModule as Record<string, unknown>).DEFAULT_FILE_LOCK_OPTIONS as
      { timeoutMs: number; staleMs: number; renewMs: number; refreshTimeoutMs: number } | undefined;
    expect(defaults).toBeDefined();
    expect(defaults!.timeoutMs).toBeGreaterThan(defaults!.staleMs);
    expect(defaults!.renewMs).toBeLessThan(defaults!.staleMs / 2);
    expect(defaults!.refreshTimeoutMs).toBeLessThan(defaults!.staleMs / 2);
  });

  it("with only a stale age given, waits long enough to take over a crashed holder's fresh lock", async () => {
    const path = join(tempDir(), "refresh.lock");
    writeFileSync(path, "crashed-just-now");
    const held = await acquireFileLock(path, { staleMs: 300, pollMs: 10 });
    await releaseOf(held);
  });
});

describe("finding 5: a login save takes the refresh lock", () => {
  it("waits for a refresh in another process before writing the new grant", async () => {
    const dir = tempDir();
    const store = new TokenStore({
      dir,
      refreshGrant: async () => ({}),
      crossProcessLock: { pollMs: 5 },
    });
    const held = await acquireFileLock(store.refreshLockPath());
    const saving = store.saveUnderLock({
      accessToken: "from-login",
      refreshToken: "r",
      expiresAt: Date.now() + 3_600_000,
      scope: "",
      obtainedAt: 0,
    });
    await sleep(100);
    const reader = () => new TokenStore({ dir, refreshGrant: async () => ({}) }).load();
    expect(reader()).toBeNull();
    await releaseOf(held);
    await saving;
    expect(reader()?.accessToken).toBe("from-login");
  });
});

describe("requestOAuthToken passes a caller's signal to fetch", () => {
  it("so a bounded refresh really stops the request", async () => {
    const { requestOAuthToken } = await import("../src/auth/index.js");
    let seen: AbortSignal | undefined;
    const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
      seen = init?.signal ?? undefined;
      return new Response('{"access_token":"a","expires_in":60}', { status: 200 });
    }) as typeof fetch;
    const stop = new AbortController();
    stop.abort(new Error("stopped"));
    await requestOAuthToken("https://t.test/token", {}, "cid", "sec", fetchImpl, "Acme", {
      signal: stop.signal,
    });
    // Fetch gets a signal linked to the caller's until the vendor
    // answers, not the caller's own object.
    expect(seen?.aborted).toBe(true);
    expect(seen?.reason).toBe(stop.signal.reason);
  });
});
