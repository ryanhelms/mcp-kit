import { randomBytes } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { McpKitError } from "../util/errors.js";
import { log } from "../util/logger.js";

/*
 * A cross-process lock on one file, for the token refresh.
 *
 * The TokenStore's single-flight refresh only spans one process. Two
 * processes on one machine (the Claude Code plugin and a terminal `npm run
 * dev`, or two plugin sessions) share one tokens.json, and a vendor that
 * rotates refresh tokens (Notion, Procore, Atlassian) invalidates the old one
 * on first use: refreshing twice spends a token the first refresh replaced.
 *
 * How it stays sound:
 *
 * - The lock file holds an owner token, written before the file appears
 *   (written to a private name, then hard-linked into place, which fails if
 *   the lock exists).
 * - Every change to the lock file (take, take over a stale one, renew,
 *   release) happens under a guard file taken the same way, and each guarded
 *   step is synchronous: a few file calls with no await. So two waiters that
 *   both see a stale lock cannot both replace it: the second, holding the
 *   guard after the first, sees the first's fresh lock.
 * - A holder touches its lock every `renewMs`, so a live holder is never
 *   stale. It renews and releases only while the file still holds its token.
 * - A guard left by a process killed inside a guarded step (microseconds) is
 *   cleared after `guardStaleMs`, by renaming it aside and checking the
 *   renamed file is the one judged dead. If it is not, it is put back.
 */

export interface FileLockOptions {
  /** Give up waiting after this long. Default 45 s: longer than `staleMs`. */
  timeoutMs?: number;
  /** A lock not renewed for this long is a crashed holder's, and is taken over. Default 30 s. */
  staleMs?: number;
  /** How often a holder renews its lock. Default 5 s. */
  renewMs?: number;
  /** Poll interval while waiting. Default 50 ms. */
  pollMs?: number;
  /** A guard older than this was left by a killed process. Default 2 s. */
  guardStaleMs?: number;
}

/** The lock's defaults. The wait outlasts the stale age, so the first refresh after a crash succeeds. */
export const DEFAULT_FILE_LOCK_OPTIONS = Object.freeze({
  timeoutMs: 45_000,
  staleMs: 30_000,
  renewMs: 5_000,
  pollMs: 50,
  guardStaleMs: 2_000,
  /** TokenStore's bound on one token request under the lock: well under `staleMs`. */
  refreshTimeoutMs: 10_000,
});

/** A held lock. */
export interface FileLockHandle {
  /** This holder's owner token, as written in the lock file. */
  readonly token: string;
  /** Aborted if the lock is found to belong to someone else (this holder stalled past `staleMs`). */
  readonly signal: AbortSignal;
  /** True while the lock file still holds this holder's token. */
  owned(): boolean;
  /** Stops renewing and removes the lock file, only if it is still this holder's. */
  release(): Promise<void>;
}

function errno(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code;
}

/** Creates `path` holding `content`, atomically: false if it already exists. */
function createWith(path: string, content: string, token: string): boolean {
  const tmp = `${path}.${token}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  try {
    linkSync(tmp, path);
    return true;
  } catch (err) {
    if (errno(err) === "EEXIST") return false;
    throw err;
  } finally {
    unlinkSync(tmp);
  }
}

function readOwner(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if (errno(err) === "ENOENT") return undefined;
    throw err;
  }
}

function statOf(path: string): { mtimeMs: number; ino: number } | undefined {
  try {
    const s = statSync(path);
    return { mtimeMs: s.mtimeMs, ino: s.ino };
  } catch (err) {
    if (errno(err) === "ENOENT") return undefined;
    throw err;
  }
}

/**
 * Runs `step` (synchronous) while holding the guard. Returns undefined when
 * the guard is busy; the caller polls.
 */
function guarded<T>(
  path: string,
  token: string,
  guardStaleMs: number,
  step: () => T,
): T | undefined {
  const guard = `${path}.guard`;
  if (!createWith(guard, token, token)) {
    clearDeadGuard(guard, token, guardStaleMs);
    return undefined;
  }
  try {
    return step();
  } finally {
    // Our own guard: nobody else changes it while it is fresh.
    if (readOwner(guard) === token) unlinkSync(guard);
  }
}

/** Clears a guard left by a killed process, without ever clearing a live one for good. */
function clearDeadGuard(guard: string, token: string, guardStaleMs: number): void {
  const seen = statOf(guard);
  if (!seen || Date.now() - seen.mtimeMs <= guardStaleMs) return;
  const aside = `${guard}.${token}.dead`;
  try {
    renameSync(guard, aside);
  } catch (err) {
    if (errno(err) === "ENOENT") return;
    throw err;
  }
  const moved = statOf(aside);
  if (moved && moved.ino !== seen.ino) {
    // Another waiter cleared the dead guard and took a fresh one in between:
    // this rename moved theirs. Put it back; if a third took the name
    // meanwhile, theirs wins and the moved one lapses.
    try {
      linkSync(aside, guard);
    } catch {
      // EEXIST: see above.
    }
  }
  unlinkSync(aside);
}

/**
 * Takes the lock at `path`, waiting for another holder. A lock not renewed
 * for `staleMs` (its holder crashed) is taken over; only one waiter can win
 * that. The returned handle renews the lock until released.
 */
export async function acquireFileLock(
  path: string,
  opts: FileLockOptions = {},
): Promise<FileLockHandle> {
  const staleMs = opts.staleMs ?? DEFAULT_FILE_LOCK_OPTIONS.staleMs;
  const timeoutMs =
    opts.timeoutMs ??
    (opts.staleMs === undefined ? DEFAULT_FILE_LOCK_OPTIONS.timeoutMs : Math.ceil(staleMs * 1.5));
  const renewMs =
    opts.renewMs ?? Math.min(DEFAULT_FILE_LOCK_OPTIONS.renewMs, Math.floor(staleMs / 4));
  const pollMs = opts.pollMs ?? DEFAULT_FILE_LOCK_OPTIONS.pollMs;
  const guardStaleMs = opts.guardStaleMs ?? DEFAULT_FILE_LOCK_OPTIONS.guardStaleMs;
  const token = `${process.pid}.${randomBytes(12).toString("hex")}`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });

  const take = (): boolean =>
    guarded(path, token, guardStaleMs, () => {
      const current = statOf(path);
      if (current && Date.now() - current.mtimeMs <= staleMs) return false;
      if (current) unlinkSync(path); // stale, and nobody else can act on it while we hold the guard
      return createWith(path, token, token);
    }) === true;

  const deadline = Date.now() + timeoutMs;
  while (!take()) {
    if (Date.now() >= deadline) {
      throw new McpKitError(
        `Timed out after ${Math.round(timeoutMs / 1000)} s waiting for another process's token refresh.`,
        `If no other server process is running, delete ${path} and retry.`,
      );
    }
    await delay(pollMs);
  }

  const lost = new AbortController();
  const owned = () => readOwner(path) === token;
  const renew = setInterval(() => {
    const kept = guarded(path, token, guardStaleMs, () => {
      if (!owned()) return false;
      const now = new Date();
      utimesSync(path, now, now);
      return true;
    });
    if (kept === false) {
      clearInterval(renew);
      log.warn("the refresh lock was taken over while held", { path });
      lost.abort(new McpKitError("The refresh lock was taken over by another process."));
    }
  }, renewMs);
  renew.unref();

  let released = false;
  return {
    token,
    signal: lost.signal,
    owned,
    async release() {
      if (released) return;
      released = true;
      clearInterval(renew);
      // Only our own lock, checked and removed under the guard.
      const give = Date.now() + Math.max(guardStaleMs * 2, 1_000);
      const removeOwn = () => {
        if (owned()) unlinkSync(path);
        return true;
      };
      while (guarded(path, token, guardStaleMs, removeOwn) === undefined) {
        if (Date.now() >= give) return; // it goes stale and is taken over
        await delay(Math.min(pollMs, 10));
      }
    },
  };
}

/** Runs `fn` while holding the lock at `path`, and always releases it. */
export async function withFileLock<T>(
  path: string,
  fn: (lock: FileLockHandle) => Promise<T>,
  opts: FileLockOptions = {},
): Promise<T> {
  const lock = await acquireFileLock(path, opts);
  try {
    return await fn(lock);
  } finally {
    await lock.release();
  }
}
