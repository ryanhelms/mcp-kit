import {
  parseLastGoodRecord,
  redisKey,
  serialiseLastGood,
  type LastGoodInput,
  type LastGoodRecord,
} from "./contract.js";
import type { SettingsManifest } from "./manifest.js";
import type { ConfigEnvironment, ConfigMode } from "./mode.js";
import { ConfigReadError, withDeadline } from "./readError.js";
import {
  CONFIG_REDIS_CONNECT_TIMEOUT_MS,
  classifyRedisFailure,
  type RedisLike,
} from "./redisClient.js";

/*
 * The Redis last-good copy. One key per environment and
 * service, no TTL: the copy is the last good read, however old, and `ageMs`
 * says how old. The bytes are built by serialiseLastGood, so a resolved
 * secret or an env-only value cannot reach them.
 */

/** Writes the copy. Throws ConfigReadError; the loader logs a failed save and carries on. */
export async function saveLastGood(
  redis: RedisLike,
  manifest: SettingsManifest,
  input: LastGoodInput,
  options: { timeoutMs?: number } = {},
): Promise<void> {
  const key = redisKey(input.environment, input.service);
  const bytes = serialiseLastGood(manifest, input);
  try {
    await withDeadline(options.timeoutMs ?? CONFIG_REDIS_CONNECT_TIMEOUT_MS, undefined, () =>
      redis.set(key, bytes),
    );
  } catch (err) {
    throw classifyRedisFailure(redis, err);
  }
}

export interface ReadLastGoodOptions {
  service: string;
  environment: ConfigEnvironment;
  mode: ConfigMode;
  /** This start's developer (local mode), or undefined for none. */
  developer: string | undefined;
  timeoutMs?: number;
}

/**
 * Reads and checks the copy. Throws ConfigReadError:
 *
 * - `not-found`: no copy;
 * - `invalid`: not a version 1 record;
 * - `rejected`: a copy for another service or environment, or one whose
 *   developer is not this start's. That covers a copy for another developer
 *   and a copy carrying a developer when this start has none, so a bare
 *   restart never serves someone's labelled values. A deployed start has no
 *   developer, so a copy carrying one is always rejected there.
 *
 * Values are not validated here: the loader validates them against the
 * current manifest, like every other source.
 */
export async function readLastGood(
  redis: RedisLike,
  options: ReadLastGoodOptions,
): Promise<LastGoodRecord> {
  const key = redisKey(options.environment, options.service);
  let text: string | null;
  try {
    text = await withDeadline(options.timeoutMs ?? CONFIG_REDIS_CONNECT_TIMEOUT_MS, undefined, () =>
      redis.get(key),
    );
  } catch (err) {
    throw classifyRedisFailure(redis, err);
  }
  if (text === null || text === undefined)
    throw new ConfigReadError("redis", "not-found", "no copy");
  let record: LastGoodRecord;
  try {
    record = parseLastGoodRecord(text);
  } catch {
    throw new ConfigReadError("redis", "invalid", "not a version 1 record");
  }
  if (record.service !== options.service || record.environment !== options.environment) {
    throw new ConfigReadError("redis", "rejected", "a copy for another service or environment");
  }
  const current = options.mode === "local" ? options.developer : undefined;
  if (record.developer !== undefined && record.developer !== current) {
    throw new ConfigReadError(
      "redis",
      "rejected",
      current === undefined
        ? "the copy carries a developer and this start has none"
        : "the copy belongs to another developer",
    );
  }
  return record;
}
