import { ConfigReadError, withDeadline } from "./readError.js";

/*
 * The Redis client the last-good copy uses, by injection.
 *
 * The kit has no Redis dependency and no optional peer: some registries drop
 * `peerDependenciesMeta`, so an optional peer would be installed into every
 * consumer (test/package-manifest.test.ts). A server that wants the
 * copy passes its own `ioredis` constructor to `connectConfigRedis`, or hands
 * `loadServiceConfig` a client it already has. Without either, the copy is
 * `unavailable` and the chain moves on to the environment.
 */

/** The three commands the loader sends: GET, SET and PING (the Redis user may run no others). */
export interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  /** Closes a connection the loader opened. Never called on a client the server passed in. */
  quit?(): Promise<unknown>;
  disconnect?(): void;
}

/** What `connectConfigRedis` needs from `ioredis`'s default export, typed structurally. */
export type RedisConstructorLike = new (
  url: string,
  options: Record<string, unknown>,
) => RedisLike & { connect(): Promise<unknown> };

/** The connection deadline: Redis is a fallback and must not hold a start open. */
export const CONFIG_REDIS_CONNECT_TIMEOUT_MS = 2_000;

/**
 * The options every config connection is made with:
 *
 * - `enableReadyCheck: false`: the ready check runs `INFO`, which a config
 *   user (GET, SET, PING only) is not allowed.
 * - `lazyConnect`: nothing happens until `connect()`, under the deadline.
 * - one attempt, no retries, no offline queue: a fallback fails fast.
 */
export const CONFIG_REDIS_OPTIONS: Readonly<Record<string, unknown>> = Object.freeze({
  enableReadyCheck: false,
  lazyConnect: true,
  connectTimeout: CONFIG_REDIS_CONNECT_TIMEOUT_MS,
  maxRetriesPerRequest: 0,
  enableOfflineQueue: false,
  retryStrategy: () => null,
  reconnectOnError: () => false,
});

/** Redis replies that mean the user or password was refused. */
const AUTH_WORDS = ["WRONGPASS", "NOAUTH", "NOPERM"] as const;

/**
 * Maps a Redis or network error to a reason. Only a reply word (`NOPERM`,
 * `WRONGPASS`) or an error code is kept, never the message: a message can
 * carry the URL, and a URL can carry the password.
 */
export function classifyRedisError(err: unknown): ConfigReadError {
  if (err instanceof ConfigReadError) return err;
  const e = (err ?? {}) as { name?: unknown; message?: unknown; code?: unknown };
  const message = typeof e.message === "string" ? e.message : "";
  const auth = AUTH_WORDS.find((w) => new RegExp(`\\b${w}\\b`).test(message));
  if (auth) return new ConfigReadError("redis", "unauthorized", auth);
  if (/invalid username-password/i.test(message)) {
    return new ConfigReadError("redis", "unauthorized", "WRONGPASS");
  }
  const word = /^([A-Z]{3,20})\b/.exec(message)?.[1];
  const code =
    typeof e.code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(e.code) ? e.code : undefined;
  if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") {
    return new ConfigReadError("redis", "unavailable", "no Redis client installed");
  }
  if (code === "ETIMEDOUT" || e.name === "AbortError" || e.name === "DeadlineExpired") {
    return new ConfigReadError("redis", "timeout", code);
  }
  return new ConfigReadError("redis", "unreachable", code ?? word);
}

/*
 * ioredis reports a refused password as an `error` event and then
 * rejects connect() with "Connection is closed.". With no `error` listener it
 * prints "[ioredis] Unhandled error event" and a stack, and the rejection
 * alone reads as unreachable. So the kit keeps its own listener on every
 * client it uses, remembers the last error, and classifies from it.
 */

interface EmitterLike {
  on?(event: "error", listener: (err: unknown) => void): unknown;
  off?(event: "error", listener: (err: unknown) => void): unknown;
  removeListener?(event: "error", listener: (err: unknown) => void): unknown;
}

const watched = new WeakMap<object, { last: unknown; listener: (err: unknown) => void }>();

/**
 * Adds the kit's `error` listener to a client, beside any the caller has
 * (none is removed). Idempotent. A client with no `on` method is left alone.
 */
export function watchRedisErrors(client: RedisLike): void {
  const c = client as RedisLike & EmitterLike;
  if (watched.has(c) || typeof c.on !== "function") return;
  const state = {
    last: undefined as unknown,
    listener: (err: unknown) => {
      state.last = err;
    },
  };
  watched.set(c, state);
  c.on("error", state.listener);
}

/** Removes the kit's listener, for a client the server owns. The caller's listeners stay. */
export function unwatchRedisErrors(client: RedisLike): void {
  const c = client as RedisLike & EmitterLike;
  const state = watched.get(c);
  if (!state) return;
  watched.delete(c);
  if (typeof c.off === "function") c.off("error", state.listener);
  else c.removeListener?.("error", state.listener);
}

/**
 * Classifies a failed call on a watched client. A specific reason from the
 * call itself (unauthorized, timeout) wins; otherwise the last `error` event
 * the client raised, which is where ioredis puts WRONGPASS or ECONNREFUSED
 * before rejecting with a generic "Connection is closed.".
 */
export function classifyRedisFailure(client: RedisLike | undefined, err: unknown): ConfigReadError {
  const direct = classifyRedisError(err);
  const last = client ? watched.get(client)?.last : undefined;
  const fromLast = last === undefined ? undefined : classifyRedisError(last);
  // A refused password explains whatever followed it, a timeout included.
  if (fromLast?.reason === "unauthorized") return fromLast;
  if (direct.reason !== "unreachable" || direct.detail !== undefined) return direct;
  return fromLast ?? direct;
}

/**
 * Opens a Redis connection for the configuration loader with the server's
 * own `ioredis` constructor:
 *
 * ```ts
 * import { Redis } from "ioredis";
 * const redis = (url: string) => connectConfigRedis(Redis, url);
 * await loadServiceConfig({ service, manifest, redis });
 * ```
 *
 * Connects within 2 s or throws a ConfigReadError (`timeout`, `unauthorized`
 * for a refused user, `unreachable`, or `unavailable` when no constructor was
 * given). The URL is never logged or copied into an error.
 */
export async function connectConfigRedis(
  RedisCtor: RedisConstructorLike | undefined,
  url: string,
  options: { timeoutMs?: number } = {},
): Promise<RedisLike> {
  if (typeof RedisCtor !== "function") {
    throw new ConfigReadError("redis", "unavailable", "no Redis client given");
  }
  let client: (RedisLike & { connect(): Promise<unknown> }) | undefined;
  try {
    client = new RedisCtor(url, { ...CONFIG_REDIS_OPTIONS });
    // Before connect(): the first error event can arrive during it.
    watchRedisErrors(client);
    const c = client;
    await withDeadline(options.timeoutMs ?? CONFIG_REDIS_CONNECT_TIMEOUT_MS, undefined, async () =>
      c.connect(),
    );
    return client;
  } catch (err) {
    try {
      client?.disconnect?.();
    } catch {
      // Closing is best effort.
    }
    throw classifyRedisFailure(client, err);
  }
}
