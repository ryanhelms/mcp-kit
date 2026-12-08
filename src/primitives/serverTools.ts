import { z } from "zod";
import type { StoredTokens } from "../auth/tokenStore.js";
import { NON_EXPIRING_AT } from "../auth/tokenStore.js";
import { isPersistent, type PersistentTokenSource } from "../auth/tokenSource.js";
import { CallbackPortInUseError, openBrowser, type StartedOAuthLogin } from "../auth/login.js";
import { tokenKey } from "../client/vendorClient.js";
import { itemEnvelope } from "../compaction/envelope.js";
import { McpKitError } from "../util/errors.js";
import { log } from "../util/logger.js";
import { inKubernetes } from "../util/serverEnv.js";
import type { AuditActorFn } from "./compiled.js";
import { defineTool, type KitToolContext, type RegisteredTool } from "./types.js";

/*
 * The hand-written tools every server repeats: the audit for a
 * curated write tool, with the actor looked up once per caller, the whoami
 * frame, and the login tool around startOAuthLogin.
 */

// ---------------------------------------------------------------- audit actor

export interface CachedActorOptions {
  /** How long one caller's actor is kept. Default 10 minutes. */
  ttlMs?: number;
  /** Most callers kept. The oldest goes first. Default 500. */
  maxEntries?: number;
  /** Test seam. */
  now?: () => number;
}

/**
 * An AuditActorFn that asks `lookup` (a `/users/me` read, usually) once per
 * caller and keeps the answer. The key is a hash of the caller's token, so a
 * bearer-mode server, which builds a context per request, still looks each
 * caller up once. It never blocks or fails a write: a failed lookup is
 * "unknown" and is not kept, so the next write asks again.
 *
 * What the cache can get wrong: the actor is kept for `ttlMs`
 * (default 10 minutes) per token hash, not per person. While a token stays
 * the same, its owner cannot change, so a bearer caller is always logged as
 * the right person. The window matters only where the same token string
 * could come to mean someone else: in practice, a server whose operator
 * credential is a fixed integration token that is reassigned to another
 * owner on the vendor's side. Then writes made inside the window log the old
 * owner. A sign-in that stores a new grant changes the token, so it starts a
 * fresh entry. Pass a shorter `ttlMs` if the audit log must follow such a
 * reassignment sooner; each miss costs one lookup read.
 */
export function cachedAuditActor<Ctx extends KitToolContext>(
  lookup: (ctx: Ctx) => Promise<string | null | undefined>,
  opts: CachedActorOptions = {},
): AuditActorFn<Ctx> {
  const ttlMs = opts.ttlMs ?? 10 * 60_000;
  const max = opts.maxEntries ?? 500;
  const now = opts.now ?? Date.now;
  const cache = new Map<string, { actor: string; at: number }>();
  return async (ctx) => {
    let key: string;
    try {
      key = tokenKey(await ctx.auth.getAccessToken());
    } catch {
      return "unknown";
    }
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.actor;
    let actor: string | null | undefined;
    try {
      actor = await lookup(ctx);
    } catch {
      return "unknown";
    }
    if (!actor) return "unknown";
    cache.delete(key);
    cache.set(key, { actor, at: now() });
    while (cache.size > max) cache.delete(cache.keys().next().value as string);
    return actor;
  };
}

export interface AuditWriteInput<Ctx extends KitToolContext> {
  /** The tool making the write. */
  tool: string;
  /** What the write will do, in words a reviewer can read. Never a token or a file's bytes. */
  params: Record<string, unknown>;
  actor: AuditActorFn<Ctx>;
  projectId?: string;
  /** "Notion": named in the refusal. */
  vendorLabel: string;
  /** Hint on a refusal. Default: check the audit log is writable. */
  hint?: string;
}

/**
 * The audit line for a hand-written write tool. Call it BEFORE the write
 * sends anything: the actor lookup (a read) comes first and never fails the
 * write, then the entry is written, and a failed entry throws, so the write
 * never runs. The same rule `<prefix>_call_write` keeps.
 */
export async function auditWrite<Ctx extends KitToolContext>(
  ctx: Ctx,
  input: AuditWriteInput<Ctx>,
): Promise<void> {
  const actor = await input.actor(ctx);
  try {
    ctx.audit({
      timestamp: new Date().toISOString(),
      tool: input.tool,
      projectId: input.projectId ?? "",
      actor,
      params: input.params,
    });
  } catch {
    throw new McpKitError(
      `${input.tool} was refused: its audit entry could not be written, so nothing was sent to ${input.vendorLabel}.`,
      input.hint ?? "Check that the server can write its audit log, then retry.",
    );
  }
}

/** A short, loggable preview of text a write will send. */
export function auditPreview(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max) + "…" : flat;
}

// --------------------------------------------------------------------- expiry

/**
 * An expiry for a person to read: ISO time, or null for a grant that does not
 * expire. A day of slack also reads a grant stored a few ms short of
 * NON_EXPIRING_AT as non-expiring.
 */
export function expiryOf(expiresAt: number | null | undefined): string | null {
  if (expiresAt === null || expiresAt === undefined) return null;
  return expiresAt >= NON_EXPIRING_AT - 86_400_000 ? null : new Date(expiresAt).toISOString();
}

// --------------------------------------------------------------------- whoami

export interface WhoamiToolOptions<Ctx extends KitToolContext> {
  /** Tool-name prefix: "notion" makes `notion_whoami`. */
  prefix: string;
  /** "Notion": named in the description. */
  vendorLabel: string;
  description?: string;
  /** Who the credential belongs to, from the vendor (`/users/me`). */
  identity: (ctx: Ctx) => Promise<Record<string, unknown>>;
  /** More fields, e.g. the identity a login stored beside the token. */
  extra?: (ctx: Ctx, stored: StoredTokens | null) => Record<string, unknown>;
}

/**
 * `<prefix>_whoami`: the vendor's identity, plus what every server reports
 * the same way: where the token came from, whether writes are on, and (for a
 * stored grant) when it expires.
 */
export function createWhoamiTool<Ctx extends KitToolContext>(
  opts: WhoamiToolOptions<Ctx>,
): RegisteredTool<Ctx> {
  return defineTool<Ctx, Record<string, never>>({
    name: `${opts.prefix}_whoami`,
    title: "Who am I",
    description:
      opts.description ??
      `Returns the ${opts.vendorLabel} identity this server is using, where its token came ` +
        "from, and whether write tools are enabled. Call this first to verify the connection.",
    inputSchema: {},
    handler: async (_args, ctx) => {
      const identity = await opts.identity(ctx);
      const stored = isPersistent(ctx.auth) ? ctx.auth.load() : null;
      return itemEnvelope({
        ...identity,
        tokenOrigin: ctx.auth.describe().origin,
        writesEnabled: ctx.config.writesEnabled,
        ...(opts.extra?.(ctx, stored) ?? {}),
        ...(stored ? { tokenExpiresAt: expiryOf(stored.expiresAt) } : {}),
      });
    },
  });
}

// ---------------------------------------------------------------------- login

/** The run mode a login tool checks. The env loader's ServerEnv has both fields. */
interface ModeConfig {
  transport?: string;
  inKubernetes?: boolean;
}

/** The test seam: what opens the browser, and how long sign-in waits. */
export interface LoginToolHooks {
  openUrl: (url: string) => void;
  timeoutMs: number | undefined;
}

export interface LoginToolOptions<Ctx extends KitToolContext, T extends StoredTokens> {
  /** Tool-name prefix: "notion" makes `notion_login`. */
  prefix: string;
  /**
   * Add an optional `cancel` argument. `cancel: true` ends the
   * pending sign-in and frees the callback port, unless a code is being
   * exchanged. Default false: the tool takes no arguments.
   */
  allowCancel?: boolean;
  vendorLabel: string;
  description?: string;
  /**
   * Starts the flow: usually `startOAuthLogin({...vendor options, ...hooks})`.
   * `hooks` carries the browser opener and timeout to pass on.
   */
  start: (
    ctx: Ctx,
    hooks: { openUrl: (url: string) => void; timeoutMs?: number },
  ) => Promise<StartedOAuthLogin<T>>;
  /**
   * The store a grant is saved into. Default: `ctx.auth` when it can persist.
   * Return undefined to refuse (the server runs on a fixed token).
   */
  store?: (ctx: Ctx) => PersistentTokenSource | undefined;
  /** The refusal when there is no store, e.g. "This server uses NOTION_MCP_TOKEN …". */
  noStore?: { message: string; hint?: string };
  /** Refuse over HTTP: only one person at a terminal signs in. Default true. */
  stdioOnly?: boolean;
  /** Fields added to the `signed_in` answer, e.g. the workspace a login stored. */
  signedIn?: (stored: T | null, ctx: Ctx) => Record<string, unknown>;
  /** Fields for the "stored a grant" log line. Never a token. */
  logFields?: (tokens: T) => Record<string, string>;
  /** Shared, mutable test seam. Default: the browser, the flow's own timeout. */
  hooks?: LoginToolHooks;
}

interface PendingLogin {
  authorizeUrl: string;
  startedAt: number;
  settled: "pending" | "ok" | "failed";
  error: string | undefined;
  /** The flow's own handle, for its unverified error and an explicit cancel. */
  started?: StartedOAuthLogin<StoredTokens>;
  /** The grant is being saved; a cancel now would misreport it. */
  saving?: boolean;
}

/**
 * `<prefix>_login`: interactive sign-in for the local plugin. It never blocks
 * on the browser: the first call starts the flow and returns the authorize
 * URL; a later call reports the outcome. One sign-in per store at a time.
 *
 * Refused over HTTP (stdioOnly) and always inside Kubernetes: a hosted server
 * runs on each caller's own token and must never hold a person's grant.
 * Nothing it returns or logs carries a token or the client secret.
 */
export function createLoginTool<Ctx extends KitToolContext, T extends StoredTokens = StoredTokens>(
  opts: LoginToolOptions<Ctx, T>,
): RegisteredTool<Ctx> {
  const name = `${opts.prefix}_login`;
  const hooks: LoginToolHooks = opts.hooks ?? { openUrl: openBrowser, timeoutMs: undefined };
  const pendingByStore = new WeakMap<object, PendingLogin>();

  const storeFor = (ctx: Ctx): PersistentTokenSource => {
    const mode = ctx.config as ModeConfig;
    if ((opts.stdioOnly ?? true) && mode.transport !== undefined && mode.transport !== "stdio") {
      throw new McpKitError(
        `${name} runs only in the local plugin (stdio). This server is running over HTTP.`,
        `Over HTTP each request carries the caller's own ${opts.vendorLabel} token. ` +
          "Connect it the way this deployment expects instead.",
      );
    }
    if (mode.inKubernetes === true || inKubernetes()) {
      throw new McpKitError(
        `${name} is refused inside Kubernetes (KUBERNETES_SERVICE_HOST is set).`,
        `A cluster workload must never hold a person's ${opts.vendorLabel} grant.`,
      );
    }
    const store = opts.store ? opts.store(ctx) : isPersistent(ctx.auth) ? ctx.auth : undefined;
    if (!store) {
      throw new McpKitError(
        opts.noStore?.message ?? "This server has no token store to sign in to.",
        opts.noStore?.hint,
      );
    }
    return store;
  };

  return defineTool<Ctx, { cancel?: z.ZodOptional<z.ZodBoolean> }>({
    name,
    title: `Sign in to ${opts.vendorLabel}`,
    description:
      opts.description ??
      `Starts, or reports on, ${opts.vendorLabel} sign-in for the local plugin. The first call ` +
        "opens the browser and returns the authorization URL at once. Call again after the " +
        "person finishes to confirm the grant was stored. Local (stdio) only.",
    inputSchema: opts.allowCancel
      ? {
          cancel: z
            .boolean()
            .optional()
            .describe(
              "true ends a sign-in in progress so a new one can start. Only when the person asks to stop or retry.",
            ),
        }
      : {},
    handler: async (args, ctx) => {
      const store = storeFor(ctx);
      const pending = pendingByStore.get(store);
      if (pending?.settled === "pending") {
        // A provider error from a callback with no state (recorded
        // only when the server opted in). Anyone can send one, so it is only
        // reported. A progress check, which the model makes unprompted, never
        // ends the flow; only an explicit cancel does, and never while a code
        // is being exchanged or its grant saved, since the vendor may already
        // have issued it.
        const providerError = pending.started?.unverifiedError?.();
        const busy = pending.saving === true || pending.started?.exchanging?.() === true;
        if (opts.allowCancel && args.cancel === true && !busy) {
          pending.started?.cancel();
          pendingByStore.delete(store);
          log.info(`${name} cancelled a sign-in in progress`, {
            ...(providerError === undefined ? {} : { providerError }),
          });
          return {
            data: {
              status: "cancelled",
              ...(providerError === undefined ? {} : { providerError }),
            },
            hint: `Call ${name} again to start a new sign-in.`,
          };
        }
        return {
          data: {
            status: "waiting_for_browser",
            authorizeUrl: pending.authorizeUrl,
            waitingForSeconds: Math.round((Date.now() - pending.startedAt) / 1000),
            ...(providerError === undefined ? {} : { providerError }),
            ...(args.cancel === true && busy ? { exchanging: true } : {}),
          },
          hint:
            args.cancel === true && busy
              ? `The browser has returned and the grant is being stored; call ${name} again in a moment.`
              : providerError !== undefined && opts.allowCancel
                ? `${opts.vendorLabel} may have refused the sign-in ("${providerError}"). If the person ` +
                  `says it failed, call ${name} with cancel: true, then again to retry.`
                : `Finish sign-in in the browser at the URL above, then call ${name} again.`,
        };
      }
      if (pending?.settled === "ok") {
        pendingByStore.delete(store);
        const stored = store.load() as T | null;
        return {
          data: {
            status: "signed_in",
            ...(opts.signedIn?.(stored, ctx) ?? {}),
            tokenExpiresAt: stored ? expiryOf(stored.expiresAt) : null,
          },
          hint: `Signed in. Call ${opts.prefix}_whoami to confirm who this is.`,
        };
      }
      if (pending?.settled === "failed") {
        pendingByStore.delete(store);
        return {
          data: { status: "failed", error: pending.error ?? "unknown error" },
          hint: `Sign-in did not complete. Call ${name} again to retry.`,
        };
      }

      let started: StartedOAuthLogin<T>;
      try {
        started = await opts.start(ctx, {
          openUrl: (url) => hooks.openUrl(url),
          ...(hooks.timeoutMs !== undefined ? { timeoutMs: hooks.timeoutMs } : {}),
        });
      } catch (err) {
        // The callback port is held: most often another session's sign-in.
        if (err instanceof CallbackPortInUseError) {
          return {
            data: { status: "sign_in_in_progress", callbackPort: err.port },
            hint:
              `A ${opts.vendorLabel} sign-in is already in progress (the callback port is in use). ` +
              `Finish it in the browser it opened, then call ${opts.prefix}_whoami; or wait for it ` +
              `to time out and call ${name} again.`,
          };
        }
        throw err;
      }
      const state: PendingLogin = {
        authorizeUrl: started.authorizeUrl,
        startedAt: Date.now(),
        settled: "pending",
        error: undefined,
        started: started as StartedOAuthLogin<StoredTokens>,
      };
      pendingByStore.set(store, state);
      void started.tokens
        .then(async (tokens) => {
          state.saving = true;
          // Under the refresh lock when the store has one, so a login never
          // interleaves with another process's refresh.
          const locked = store as PersistentTokenSource & {
            saveUnderLock?: (t: StoredTokens) => Promise<void>;
          };
          if (typeof locked.saveUnderLock === "function") await locked.saveUnderLock(tokens);
          else store.save(tokens);
          return tokens;
        })
        .then(
          (tokens) => {
            state.settled = "ok";
            log.info(`${name} stored a grant`, opts.logFields?.(tokens) ?? {});
          },
          (err: unknown) => {
            state.settled = "failed";
            state.error = err instanceof Error ? err.message : String(err);
            log.warn(`${name} did not complete`, { error: state.error });
          },
        );
      return {
        data: {
          status: "browser_opened",
          authorizeUrl: started.authorizeUrl,
          redirectUri: started.redirectUri,
        },
        hint:
          "A browser window should have opened. If not, open the URL above. After signing in, " +
          `call ${name} again to confirm.`,
      };
    },
  });
}
