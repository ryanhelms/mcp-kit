import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";
import { AuthRequiredError, TokenRefreshPendingError } from "../util/errors.js";
import { log } from "../util/logger.js";
import type { PersistentTokenSource, TokenInfo } from "./tokenSource.js";
import {
  DEFAULT_FILE_LOCK_OPTIONS,
  acquireFileLock,
  withFileLock,
  type FileLockHandle,
  type FileLockOptions,
} from "./refreshLock.js";

export interface StoredTokens {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  /** Space-separated scope string granted at login. */
  scope: string;
  obtainedAt: number;
}

/** What a vendor's refresh grant must hand back for the store to validate. */
export interface RefreshGrantResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
}

/** No extra fields: the store keeps exactly the kit's five. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export type NoExtra = {};

export interface TokenStoreOptions<Extra extends object = NoExtra> {
  /**
   * The server's own storage directory, e.g. `join(homedir(), ".acme-mcp")`.
   * Required: two servers on one machine must never share a store, and the
   * kit refuses to pick a name for you.
   */
  dir: string;
  /**
   * Exchanges the current refresh token for a new grant — the one vendor-
   * specific step in the refresh cycle (endpoint URL, client auth style,
   * rotation semantics). Throwing here surfaces as AuthRequiredError.
   */
  refreshGrant: (
    current: StoredTokens & Extra,
    /**
     * Under the cross-process lock: aborted when the lock is lost, or when the
     * late-grant window ends after the caller gave up. Not at
     * `refreshTimeoutMs`: a request already sent may have spent the old
     * refresh token, so it runs on and its answer is kept. Pass it to the
     * token request (`requestOAuthToken`'s `signal` option).
     */
    ctx?: { signal?: AbortSignal },
  ) => Promise<RefreshGrantResponse>;
  /** Vendor login hint shown on auth failures, e.g. "Run `npm run login` …". */
  loginHint?: string;
  /**
   * Accept a refresh grant with no `expires_in` (absent or null) and store it
   * as non-expiring, at `NON_EXPIRING_AT`. Off by default, so a vendor whose
   * tokens do expire still fails loudly on a body that forgot to say when.
   * Notion's tokens carry no expiry. A present but unusable lifetime (0,
   * negative, not a number) is refused either way.
   */
  acceptNonExpiringGrants?: boolean;
  /**
   * Hold a lock file (`<dir>/refresh.lock`) across the refresh, so two
   * processes sharing this store refresh once between them. The
   * one that waited re-reads the file and uses the grant the other wrote;
   * with a rotating refresh token, refreshing twice would spend the token the
   * first refresh already replaced. Off by default; `true` uses the lock's
   * defaults, an object tunes them.
   *
   * Under the lock the token request is bounded by `refreshTimeoutMs`
   * (default 10 s, well under the lock's 30 s stale age), and a login's save
   * (`saveUnderLock`) takes the same lock.
   */
  crossProcessLock?: boolean | TokenStoreLockOptions;
}

/** The refresh lock's options, plus the bound on one token request under it. */
export interface TokenStoreLockOptions extends FileLockOptions {
  /** Bound on one token request while the lock is held. Default 10 s. */
  refreshTimeoutMs?: number;
  /**
   * How long, after the caller has been told the refresh timed out,
   * the store still waits for the vendor's answer, holding the lock. A grant
   * that lands in this window is kept exactly like one whose save failed:
   * written at once, or held in memory under the lock. Default 20 s: with
   * the default 10 s `refreshTimeoutMs`, the lock is then held at most 40 s
   * in all, under the 45 s another process waits for it before giving up.
   */
  lateGrantMs?: number;
}

/** The default wait for a vendor answer after the caller gave up. */
export const DEFAULT_LATE_GRANT_MS = 20_000;

/** The bounds one refresh under the lock runs to. */
export interface RefreshLockTimings {
  /** The request's own bound; the caller gives up at twice this (the late-grant grace). */
  refreshTimeoutMs: number;
  /** How long after that the store still waits for the vendor's answer. */
  lateGrantMs: number;
  /** How long any acquire of this store's lock waits for the holder. */
  lockWaitMs: number;
}

/**
 * One refresh can hold the lock for 2 x refreshTimeoutMs plus the
 * late window. Another process sharing the store waits on the lock for it,
 * and must not give up first (it would fail with a lock-wait error rather
 * than read the new grant). So the lock wait is derived from the bounds: at
 * least the lock's own default, and at least the whole refresh plus a
 * margin. A server that set the lock's `timeoutMs` itself keeps it, and the
 * late window is cut to fit inside it instead (to 0 if nothing is left).
 */
export function refreshLockTimings(lock: TokenStoreLockOptions): RefreshLockTimings {
  const refreshTimeoutMs = lock.refreshTimeoutMs ?? DEFAULT_FILE_LOCK_OPTIONS.refreshTimeoutMs;
  const baseWait =
    lock.timeoutMs ??
    (lock.staleMs === undefined
      ? DEFAULT_FILE_LOCK_OPTIONS.timeoutMs
      : Math.ceil(lock.staleMs * 1.5));
  const margin = Math.min(5_000, Math.ceil(baseWait / 10));
  const wanted = lock.lateGrantMs ?? DEFAULT_LATE_GRANT_MS;
  if (lock.timeoutMs !== undefined) {
    const room = lock.timeoutMs - 2 * refreshTimeoutMs - margin;
    return {
      refreshTimeoutMs,
      lateGrantMs: Math.max(0, Math.min(wanted, room)),
      lockWaitMs: lock.timeoutMs,
    };
  }
  return {
    refreshTimeoutMs,
    lateGrantMs: wanted,
    lockWaitMs: Math.max(baseWait, 2 * refreshTimeoutMs + wanted + margin),
  };
}

/**
 * `expiresAt` for a grant that never expires: the largest epoch ms a `Date`
 * can hold (year 275760). Deliberately finite. `Infinity` serialises to
 * `null` in JSON, and a `null` expiry read back from disk compares false
 * against every deadline, which would force a refresh on every call.
 */
export const NON_EXPIRING_AT = 8_640_000_000_000_000;

/**
 * Turns a grant's `expires_in` (seconds) into an `expiresAt` (epoch ms).
 * Absent or null means the grant does not expire: `NON_EXPIRING_AT`. Anything
 * else must be a finite positive number, or this throws a RangeError. Use it
 * when building `StoredTokens` from an initial login, so that path and the
 * store's own refresh agree.
 */
export function grantExpiresAt(expiresIn: unknown, now: number = Date.now()): number {
  if (expiresIn === undefined || expiresIn === null) return NON_EXPIRING_AT;
  const seconds = Number(expiresIn);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new RangeError(`unusable token lifetime (${String(expiresIn)})`);
  }
  return Math.min(now + seconds * 1000, NON_EXPIRING_AT);
}

/** Refresh proactively when the access token is inside this window. */
const REFRESH_WINDOW_MS = 120_000;

/** Writes of a refreshed grant tried before the store keeps it in memory instead. */
const SAVE_ATTEMPTS = 3;

/** What a failed save is reported as: its error code, never its message or the grant. */
function failureCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === "string") return code;
  return err instanceof Error ? err.name : "unknown";
}

/** On-disk format version; bump when the envelope changes. */
const FILE_VERSION = 1;
const FILE_ALG = "aes-256-gcm";

interface EncryptedFile {
  /** Widened from a literal on purpose — load() must be able to see a v2. */
  v: number;
  alg: string;
  iv: string;
  tag: string;
  data: string;
}

/**
 * Node applies `writeFileSync`'s `mode` only when it CREATES the file, so a
 * tokens.json that already exists with looser permissions is never tightened.
 * chmod explicitly. Windows has no POSIX mode bits — skip it there rather than
 * pretending the call means anything.
 */
function restrictToOwner(path: string): void {
  if (process.platform === "win32") return;
  chmodSync(path, 0o600);
}

/** Convenience for vendors: `join(homedir(), dirName)`. */
export function appDir(dirName: string): string {
  return join(homedir(), dirName);
}

/**
 * Encrypted-at-rest token cache with proactive, single-flight refresh.
 *
 * Key derivation: scrypt over machine-identifying values plus a random salt
 * persisted next to the tokens (both mode 0600). This binds the file to the
 * machine/user rather than providing strong secrecy against a same-user local
 * attacker. Parameterised by app dir and refresh grant.
 */
export class TokenStore<Extra extends object = NoExtra> implements PersistentTokenSource {
  private readonly dir: string;
  private readonly refreshGrant: TokenStoreOptions<Extra>["refreshGrant"];
  private readonly loginHint: string | undefined;
  private readonly acceptNonExpiring: boolean;
  private readonly lock: TokenStoreLockOptions | undefined;
  private key: Buffer | null = null;
  private cached: (StoredTokens & Extra) | null = null;
  private refreshInFlight: Promise<StoredTokens & Extra> | null = null;
  /**
   * A refreshed grant this process holds but could not write. A
   * rotating vendor has already spent the refresh token on disk, so this is
   * the only working copy: it is served, refreshed from and written on each
   * later call until a write succeeds.
   */
  private unsaved: (StoredTokens & Extra) | null = null;
  /**
   * The refresh lock, kept while `unsaved` is set under `crossProcessLock`. No
   * other process can then refresh with the spent token on disk: it waits,
   * and once this process saves and lets go it reads the new grant.
   */
  private unsavedLock: FileLockHandle | null = null;
  /**
   * Settles once a request the caller gave up on has answered,
   * failed or run past `lateGrantMs`. Every later call waits on it first, so
   * none sends the refresh token that request may already have spent.
   */
  private late: Promise<void> | null = null;
  /** Bumped by clear(); a grant from an earlier generation is never kept. */
  private generation = 0;
  /** The refresh lock's bounds, derived once (see refreshLockTimings). */
  private readonly timings: RefreshLockTimings | undefined;
  /** The lock the pending late answer holds; refreshLocked leaves it to that wait. */
  private lateLock: FileLockHandle | null = null;

  constructor(opts: TokenStoreOptions<Extra>) {
    this.dir = opts.dir;
    this.refreshGrant = opts.refreshGrant;
    this.loginHint = opts.loginHint;
    this.acceptNonExpiring = opts.acceptNonExpiringGrants ?? false;
    this.lock =
      opts.crossProcessLock === true
        ? {}
        : opts.crossProcessLock === false || opts.crossProcessLock === undefined
          ? undefined
          : opts.crossProcessLock;
    if (this.lock !== undefined) {
      this.timings = refreshLockTimings(this.lock);
      // Every acquire waits long enough for a holder's whole bounded refresh.
      this.lock = { ...this.lock, timeoutMs: this.timings.lockWaitMs };
    }
  }

  /** Where the cross-process refresh lock lives. */
  refreshLockPath(): string {
    return join(this.dir, "refresh.lock");
  }

  private tokensPath(): string {
    return join(this.dir, "tokens.json");
  }

  private deriveKey(): Buffer {
    if (this.key) return this.key;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const saltPath = join(this.dir, "salt");
    let salt: Buffer;
    if (existsSync(saltPath)) {
      salt = readFileSync(saltPath);
    } else {
      salt = randomBytes(16);
      writeFileSync(saltPath, salt, { mode: 0o600 });
      restrictToOwner(saltPath);
    }
    const machineId = `${hostname()}|${userInfo().username}|${homedir()}`;
    this.key = scryptSync(machineId, salt, 32);
    return this.key;
  }

  save(tokens: StoredTokens & Extra): void {
    const key = this.deriveKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv(FILE_ALG, key, iv);
    const plaintext = Buffer.from(JSON.stringify(tokens), "utf8");
    const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const file: EncryptedFile = {
      v: FILE_VERSION,
      alg: FILE_ALG,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    };
    writeFileSync(this.tokensPath(), JSON.stringify(file), { mode: 0o600 });
    restrictToOwner(this.tokensPath());
    this.cached = tokens;
    this.settleUnsaved();
  }

  /** The disk now holds a grant at least as new as the unsaved one: forget it and let go of the lock. */
  private settleUnsaved(): void {
    this.unsaved = null;
    const held = this.unsavedLock;
    this.unsavedLock = null;
    held?.release().catch(() => undefined);
  }

  /** Writes a refreshed grant, retrying; returns the last failure, or null once written. */
  private persist(tokens: StoredTokens & Extra): unknown {
    let failure: unknown = null;
    for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt++) {
      try {
        this.save(tokens);
        return null;
      } catch (err) {
        failure = err;
      }
    }
    return failure;
  }

  /**
   * Tries again to write the unsaved grant. Under `crossProcessLock` only
   * while this process still owns the lock: if it was lost, another process
   * may have written since, and the next refresh takes the lock again first.
   */
  private retryUnsaved(): void {
    const tokens = this.unsaved;
    if (!tokens) return;
    if (this.lock !== undefined && !this.unsavedLock?.owned()) return;
    const failure = this.persist(tokens);
    if (failure !== null) {
      log.warn("the refreshed sign-in still cannot be saved; this process keeps it in memory", {
        error: failureCode(failure),
      });
    }
  }

  load(): (StoredTokens & Extra) | null {
    if (this.cached) return this.cached;
    if (!existsSync(this.tokensPath())) return null;
    try {
      const file = JSON.parse(readFileSync(this.tokensPath(), "utf8")) as EncryptedFile;
      // The header is a contract, not decoration. A file written by a future
      // version, or under another algorithm, must not be fed to the v1
      // decryptor — take the same graceful re-login path as a corrupt file.
      if (file.v !== FILE_VERSION || file.alg !== FILE_ALG) {
        log.warn("token cache has an unsupported header; re-authentication required", {
          v: String(file.v),
          alg: String(file.alg),
        });
        return null;
      }
      const decipher = createDecipheriv(FILE_ALG, this.deriveKey(), Buffer.from(file.iv, "base64"));
      decipher.setAuthTag(Buffer.from(file.tag, "base64"));
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(file.data, "base64")),
        decipher.final(),
      ]);
      this.cached = JSON.parse(plaintext.toString("utf8")) as StoredTokens & Extra;
      return this.cached;
    } catch {
      // Corrupt or from another machine — treat as absent, force re-login.
      log.warn("token cache unreadable; re-authentication required");
      return null;
    }
  }

  /** TokenSource: what a whoami tool reports for a machine-stored grant. */
  describe(): TokenInfo {
    const t = this.load();
    return {
      expiresAt: t?.expiresAt ?? null,
      scope: t?.scope ?? null,
      origin: "machine-store",
    };
  }

  clear(): void {
    // A grant still pending (late, or in flight) belongs to the
    // sign-in being removed; nothing from it may be written or kept.
    this.generation += 1;
    this.settleUnsaved();
    this.cached = null;
    rmSync(this.tokensPath(), { force: true });
  }

  /**
   * Returns a valid access token, refreshing proactively when inside the
   * 120 s expiry window. Concurrent callers share one refresh.
   */
  async getAccessToken(): Promise<string> {
    // A request that timed out may still answer. Wait for it rather
    // than send the refresh token it may have spent, but no longer than this
    // caller's own deadline (2 x refreshTimeoutMs, as for a refresh).
    if (this.late) await this.waitForLateGrant(this.late);
    if (this.unsaved && !this.refreshInFlight) this.retryUnsaved();
    const tokens = this.load();
    if (!tokens) throw new AuthRequiredError("no stored tokens found", this.loginHint);
    if (Date.now() < tokens.expiresAt - REFRESH_WINDOW_MS) return tokens.accessToken;

    this.refreshInFlight ??= (
      this.lock === undefined ? this.refresh(tokens) : this.refreshLocked(this.lock)
    ).finally(() => {
      this.refreshInFlight = null;
    });
    const refreshed = await this.refreshInFlight;
    return refreshed.accessToken;
  }

  /**
   * The refresh under the cross-process lock. Once it holds the lock it reads
   * the file again, past this process's cache: another process may have
   * refreshed while this one waited, and its grant is the one to use.
   */
  private async refreshLocked(lock: TokenStoreLockOptions): Promise<StoredTokens & Extra> {
    // An unsaved grant's lock is still ours: refresh under it, without waiting on ourselves.
    const kept = this.unsavedLock;
    const held = kept?.owned() ? kept : await acquireFileLock(this.refreshLockPath(), lock);
    try {
      let current: StoredTokens & Extra;
      if (this.unsaved) {
        // The disk holds a spent refresh token; this process's copy is the live one.
        current = this.unsaved;
      } else {
        this.cached = null;
        const onDisk = this.load();
        if (!onDisk) throw new AuthRequiredError("no stored tokens found", this.loginHint);
        if (Date.now() < onDisk.expiresAt - REFRESH_WINDOW_MS) return onDisk;
        current = onDisk;
      }
      return await this.refresh(current, {
        held,
        timeoutMs: this.timings!.refreshTimeoutMs,
      });
    } finally {
      if (this.lateLock === held) {
        // A request that timed out may still answer; the wait for
        // it holds the lock and lets go of it itself.
      } else if (this.unsaved) {
        // Hold the lock until the grant is written (retryUnsaved, or the next refresh).
        if (kept && kept !== held) kept.release().catch(() => undefined);
        this.unsavedLock = held;
      } else {
        await held.release();
      }
    }
  }

  /**
   * Saves a new grant (a login's) under the refresh lock when
   * `crossProcessLock` is on, so it never interleaves with another process's
   * refresh; a plain save otherwise.
   */
  async saveUnderLock(tokens: StoredTokens & Extra): Promise<void> {
    if (this.lock === undefined || this.unsavedLock?.owned()) {
      // Unlocked, or under the lock this process already holds for an unsaved grant.
      this.save(tokens);
      return;
    }
    await withFileLock(
      this.refreshLockPath(),
      async () => {
        this.save(tokens);
      },
      this.lock,
    );
  }

  /** The vendor's refresh grant, bounded by a timeout and the lock's signal when locked. */
  private async callRefreshGrant(
    current: StoredTokens & Extra,
    generation: number,
    bound?: { held: FileLockHandle; timeoutMs: number },
  ): Promise<RefreshGrantResponse> {
    if (!bound) return this.refreshGrant(current);
    // Once sent, a refresh request is never aborted at the caller's
    // deadline. The vendor may already have spent the old refresh token, and
    // an abort before its answer arrives (requestOAuthToken stops a fetch
    // until the headers come) would throw away the only working grant. So
    // the caller stops waiting at its deadline (refreshTimeoutMs, and the
    // same again as the grace given to a late answer), while the request
    // runs on to the end of the late window; only then, or when the lock is
    // lost, is it aborted. The lock is renewed meanwhile.
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, bound.held.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`the token request timed out after ${bound.timeoutMs} ms`));
      }, 2 * bound.timeoutMs);
    });
    deadline.catch(() => undefined);
    const request = this.refreshGrant(current, { signal });
    request.catch(() => undefined);
    try {
      return await Promise.race([request, deadline]);
    } catch (err) {
      if (!timedOut) throw err;
      this.awaitLateGrant(request, current, bound.held, stop, generation);
      // The grant may still arrive inside the late window, so the caller is
      // told to retry, not to sign in again. With no window left (a server's
      // own lock wait cut it to 0) the request is already stopped: a failure.
      if (this.timings!.lateGrantMs > 0)
        throw new TokenRefreshPendingError(
          `the token request timed out after ${bound.timeoutMs} ms and its answer may still arrive`,
        );
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** A token response as the stored envelope; throws AuthRequiredError for an unusable one. */
  private tokensFrom(
    response: RefreshGrantResponse,
    current: StoredTokens & Extra,
  ): StoredTokens & Extra {
    // A 200 is not proof of a usable grant. Without these checks a degenerate
    // body poisons the cache: a missing expires_in yields NaN, which compares
    // false against every deadline and turns every later call into a refresh.
    if (typeof response.access_token !== "string" || response.access_token.length === 0) {
      throw new AuthRequiredError("token refresh returned no access token", this.loginHint);
    }
    const missing = response.expires_in === undefined || response.expires_in === null;
    let expiresAt: number;
    try {
      if (missing && !this.acceptNonExpiring) throw new RangeError("no lifetime");
      expiresAt = grantExpiresAt(response.expires_in);
    } catch {
      throw new AuthRequiredError(
        `token refresh returned an unusable lifetime (${String(response.expires_in)})`,
        this.loginHint,
      );
    }
    // The extra fields (TokenStore<Extra>) ride along unchanged: a refresh
    // replaces the credential, not who it belongs to.
    return {
      ...current,
      accessToken: response.access_token,
      // Vendors that rotate (Notion) send a new refresh token on every
      // refresh, and the old one stops working: always keep the newest. Fall
      // back to the current one only when the response omits it.
      refreshToken:
        typeof response.refresh_token === "string" && response.refresh_token.length > 0
          ? response.refresh_token
          : current.refreshToken,
      expiresAt,
      scope: current.scope,
      obtainedAt: Date.now(),
    };
  }

  /** Waits for a pending late grant, up to this caller's own deadline. */
  private async waitForLateGrant(late: Promise<void>): Promise<void> {
    const limitMs = 2 * this.timings!.refreshTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gaveUp = new Promise<"gave-up">((resolve) => {
      timer = setTimeout(() => resolve("gave-up"), limitMs);
      timer.unref?.();
    });
    try {
      if ((await Promise.race([late.then(() => "done" as const), gaveUp])) === "gave-up") {
        throw new TokenRefreshPendingError(
          "a token refresh is still waiting for the vendor's answer",
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Waits up to `lateGrantMs` for the answer of a request the caller
   * gave up on, holding the refresh lock (it is renewed meanwhile, so no other
   * process refreshes with the old token). A usable grant is kept exactly as
   * a refresh whose save failed is: written now, or held in memory under the
   * lock and used by the next call. A failure, an unusable body or no answer
   * in time lets go of the lock, and clears every timer.
   */
  private awaitLateGrant(
    request: Promise<RefreshGrantResponse>,
    current: StoredTokens & Extra,
    held: FileLockHandle,
    stop: AbortController,
    generation: number,
  ): void {
    const windowMs = this.timings!.lateGrantMs;
    this.lateLock = held;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"expired">((resolve) => {
      timer = setTimeout(() => {
        // The window is over: stop the request, so nothing is left running.
        stop.abort(new Error(`no answer within the ${windowMs} ms late-grant window`));
        resolve("expired");
      }, windowMs);
      timer.unref?.();
    });
    this.late = (async () => {
      let keepLock = false;
      try {
        const outcome = await Promise.race([
          request.then(
            (response) => ({ response }),
            () => "failed" as const,
          ),
          expired,
        ]);
        if (outcome === "expired" || outcome === "failed") {
          log.warn("a timed-out token request did not hand back a grant", { outcome });
          return;
        }
        if (generation !== this.generation) {
          // Signed out (clear()) while the answer was pending: keep nothing.
          log.warn("dropped a late grant: the store was cleared while it was pending");
          return;
        }
        let tokens: StoredTokens & Extra;
        try {
          tokens = this.tokensFrom(outcome.response, current);
        } catch {
          log.warn("a timed-out token request answered without a usable grant");
          return;
        }
        log.info("kept a grant that arrived after its token request timed out");
        keepLock = this.keepGrant(tokens, held);
      } finally {
        clearTimeout(timer);
        this.late = null;
        this.lateLock = null;
        if (!keepLock) await held.release().catch(() => undefined);
      }
    })();
  }

  /**
   * Keeps a refreshed grant: written now when the lock is still ours (or
   * there is no lock), otherwise held in memory to be written under the lock
   * next time. Returns true when `held` must stay held for it.
   */
  private keepGrant(tokens: StoredTokens & Extra, held: FileLockHandle | undefined): boolean {
    const lockLost = held !== undefined && !held.owned();
    const failure = lockLost ? new Error("the refresh lock was lost") : this.persist(tokens);
    if (failure === null) return false;
    this.unsaved = tokens;
    this.cached = tokens;
    log.warn(
      "the refreshed sign-in could not be saved; this process keeps it in memory and retries the save on its next call",
      { error: lockLost ? "lock-lost" : failureCode(failure) },
    );
    if (held !== undefined && !lockLost) {
      this.unsavedLock = held;
      return true;
    }
    return false;
  }

  private async refresh(
    current: StoredTokens & Extra,
    bound?: { held: FileLockHandle; timeoutMs: number },
  ): Promise<StoredTokens & Extra> {
    log.debug("refreshing access token");
    const generation = this.generation;
    let response: RefreshGrantResponse;
    try {
      response = await this.callRefreshGrant(current, generation, bound);
    } catch (err) {
      if (err instanceof TokenRefreshPendingError) throw err;
      // No silent degradation — a failed refresh is a hard stop.
      throw new AuthRequiredError(
        `token refresh failed (${err instanceof Error ? err.message : String(err)})`,
        this.loginHint,
      );
    }
    if (generation !== this.generation) {
      // Signed out (clear()) while the request was in flight. A
      // grant written now would undo the sign-out.
      throw new AuthRequiredError("signed out while the token was being refreshed", this.loginHint);
    }
    const tokens = this.tokensFrom(response, current);
    // The vendor has answered, so a rotated refresh token is already spent on
    // its side: from here this grant must not be lost. A lost lock
    // means another process may have written since, so do not overwrite it;
    // keep the grant in memory and write it under the lock next time.
    const lockLost = bound !== undefined && !bound.held.owned();
    const failure = lockLost ? new Error("the refresh lock was lost") : this.persist(tokens);
    if (failure === null) return tokens;
    this.unsaved = tokens;
    this.cached = tokens;
    log.warn(
      "the refreshed sign-in could not be saved; this process keeps it in memory and retries the save on its next call",
      { error: lockLost ? "lock-lost" : failureCode(failure) },
    );
    return tokens;
  }
}
