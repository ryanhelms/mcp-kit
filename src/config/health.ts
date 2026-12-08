import type { ConfigResult } from "./contract.js";

/*
 * What a service reports about its configuration on
 * /healthz and in its start-up line. Names and states only: never a value.
 */

export interface ConfigHealthFields {
  config_mode: ConfigResult["mode"];
  config_adopted: boolean;
  config_source: ConfigResult["source"];
  config_age_ms: number;
  config_service: string;
  /** Local mode only. */
  config_developer?: string;
  config_overridden: string[];
  config_held_back: string[];
  /** Why a configured store was not the source; absent when it was. */
  config_fallback_reason?: string;
  /** Why the Redis copy was not used, when the environment was the source. */
  config_redis_reason?: string;
}

/**
 * The health fields. With `now`, `config_age_ms` is the values' age at that
 * moment (now minus `fetchedAt`); without it, their age at start.
 */
export function configHealthFields(config: ConfigResult, now?: number): ConfigHealthFields {
  const fetched = Date.parse(config.fetchedAt);
  const age =
    now === undefined || !Number.isFinite(fetched) ? config.ageMs : Math.max(0, now - fetched);
  return {
    config_mode: config.mode,
    config_adopted: config.adopted,
    config_source: config.source,
    config_age_ms: age,
    config_service: config.service,
    ...(config.mode === "local" && config.developer !== undefined
      ? { config_developer: config.developer }
      : {}),
    config_overridden: [...config.overridden],
    config_held_back: [...config.heldBack],
    ...(config.fallbackReason === undefined
      ? {}
      : { config_fallback_reason: config.fallbackReason }),
    ...(config.redisReason === undefined ? {} : { config_redis_reason: config.redisReason }),
  };
}
