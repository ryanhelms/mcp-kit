import { McpKitError } from "../util/errors.js";
import { log } from "../util/logger.js";
import type { AppConfigClientLike, SecretClientLike } from "./azureClients.js";
import { readAppConfiguration } from "./appConfigSource.js";
import {
  ConfigUnavailableError,
  parseLastGoodRecord,
  readBootstrapEnv,
  redisKey,
  type ConfigAttempt,
  type ConfigFailureReason,
  type ConfigResult,
  type ConfigSource,
} from "./contract.js";
import { configCredentials, type ConfigCredentials } from "./credentials.js";
import { developerFromToken } from "./developer.js";
import { resolveReferences } from "./keyVaultReferences.js";
import { readLastGood, saveLastGood } from "./lastGood.js";
import {
  defineSettings,
  isKeyVaultReference,
  isUnsetValue,
  valueShape,
  type RawSettingValue,
  settingToString,
  validateSettings,
  type RawOrigin,
  type RawSettings,
  type SettingSpec,
  type SettingValue,
  type SettingsManifest,
} from "./manifest.js";
import { detectMode, type ConfigMode } from "./mode.js";
import { serviceEndpoint } from "./endpoints.js";
import { ConfigReadError, withDeadline } from "./readError.js";
import {
  CONFIG_REDIS_CONNECT_TIMEOUT_MS,
  classifyRedisError,
  classifyRedisFailure,
  unwatchRedisErrors,
  watchRedisErrors,
  type RedisLike,
} from "./redisClient.js";

/*
 * The loader. One call, the same on a laptop and in every
 * cluster:
 *
 *   detectMode → App Configuration → Redis last-good → environment → refuse
 *
 * Each step is logged with `event: "config"`. Within a source the values are
 * validated first and the strict rule applied second, so an invalid strict
 * value fails its source and is never quietly replaced by the default.
 */

/** The Redis client: a ready one, or a factory called with CONFIG_REDIS_URL only when it is set. */
export type ConfigRedisOption = RedisLike | ((url: string) => Promise<RedisLike>);

export interface LoadServiceConfigOptions {
  /** The server's own name: the default for CONFIG_SERVICE. */
  service: string;
  manifest: SettingsManifest;
  /** Default process.env. */
  env?: NodeJS.ProcessEnv;
  /**
   * The Redis last-good copy. Usually `(url) => connectConfigRedis(Redis, url)`
   * with the server's own ioredis. Omitted: the copy is `unavailable` when
   * CONFIG_REDIS_URL is set, `not-configured` when it is not.
   */
  redis?: ConfigRedisOption;
  /** Tests: a fake App Configuration client in place of the REST one. */
  appConfigClient?: AppConfigClientLike;
  /** Tests: fake Key Vault clients in place of the REST ones. */
  secretClientFor?: (vaultUrl: string) => SecretClientLike;
  /** Tests: credentials in place of configCredentials(). */
  credentials?: ConfigCredentials;
  fetchImpl?: typeof fetch;
  /** Default Date.now. */
  now?: () => number;
}

interface Settled {
  values: Record<string, SettingValue>;
  references: Record<string, string>;
  heldBack: string[];
}

/** A failed source, as the chain records it. */
class SourceFailed extends Error {
  constructor(readonly attempt: ConfigAttempt) {
    super(attempt.reason);
  }
}

/** Where an invalid value actually came from. */
export type ConfigValueSource = "store shared" | "store label" | "redis" | "env";

/** One setting with a bad value. Never carries the value. */
export interface ConfigInvalidSetting {
  name: string;
  /** Where the bad value came from. */
  from: ConfigValueSource;
  /** Local mode, store values only: "shared" or "label". Kept for 0.12 callers; `from` says more. */
  origin?: "shared" | "label";
  /** Names the setting, the rule and the value's shape. */
  message: string;
}

/**
 * The store answered and the configuration it leads to is wrong: a value
 * fails the manifest, or a required setting is absent. Each setting names
 * where its bad value came from: usually the store, but an environment value
 * standing in for an unresolvable Key Vault reference is named as `env`. The
 * loader refuses to start rather than fall back, so a last-good copy cannot
 * hide a bad change; in a cluster the rolling update halts and the old pods
 * keep serving.
 */
export class ConfigInvalidError extends McpKitError {
  readonly service: string;
  readonly settings: readonly ConfigInvalidSetting[];

  constructor(service: string, settings: readonly ConfigInvalidSetting[], hint?: string) {
    super(
      `Invalid configuration for ${service}: ${settings
        .map((s) => `${s.message} (from ${s.from})`)
        .join("; ")}.`,
      hint ??
        (settings.every((s) => s.from === "env")
          ? "Fix the named environment variable and restart. The store answered, so the loader does not fall back."
          : "Fix the value in App Configuration and restart. The loader does not fall back to Redis or the environment for a store that answered."),
    );
    this.name = "ConfigInvalidError";
    this.service = service;
    this.settings = settings;
  }
}

/** A problem message with the value's shape added, unless it is a secret or says it already. */
function describeProblem(
  spec: SettingSpec | undefined,
  message: string,
  value: RawSettingValue,
): string {
  if (
    spec?.secret ||
    typeof value !== "string" ||
    value.trim() === "" ||
    message.includes("; got")
  ) {
    return message;
  }
  return `${message}; got ${valueShape(value.trim())}`;
}

function failed(source: ConfigSource, reason: ConfigFailureReason, detail?: string): SourceFailed {
  return new SourceFailed({ source, reason, ...(detail ? { detail } : {}) });
}

function asAttempt(source: ConfigSource, err: unknown): ConfigAttempt {
  if (err instanceof SourceFailed) return err.attempt;
  if (err instanceof ConfigReadError) {
    const detail =
      err.source === source ? err.detail : `${err.source}${err.detail ? ` ${err.detail}` : ""}`;
    return { source, reason: err.reason, ...(detail ? { detail } : {}) };
  }
  // Anything else is a bug or an unexpected library error: its message is not
  // copied, because it could carry a URL or a value.
  return { source, reason: "unreachable", detail: (err as { name?: string })?.name ?? "error" };
}

function sameValue(spec: SettingSpec, a: SettingValue, b: SettingValue): boolean {
  return settingToString(spec, a) === settingToString(spec, b);
}

/**
 * The strict rule, in one function so it can be removed whole. Applies only
 * when a store is configured for this start and the start fell back from it.
 * A strict setting's default is its safe value, and the kit cannot order an
 * enum, so "no looser than the default" is read as "equal to the default":
 * any other value is held back to the default and named.
 */
export function holdBackStrict(
  manifest: SettingsManifest,
  values: Record<string, SettingValue>,
  context: { storeConfigured: boolean; source: ConfigSource },
): string[] {
  if (!context.storeConfigured || context.source === "app-configuration") return [];
  const heldBack: string[] = [];
  for (const spec of manifest.settings) {
    if (!spec.strict || spec.default === undefined) continue;
    const value = values[spec.name];
    if (value === undefined || sameValue(spec, value, spec.default)) continue;
    values[spec.name] = spec.default;
    heldBack.push(spec.name);
  }
  return heldBack;
}

/** The names in an attempt's detail, each with where its value came from: "A (env), B (env)". */
function problemNames(problems: { name: string }[], from: ConfigValueSource): string {
  return [...new Set(problems.map((p) => p.name))].map((n) => `${n} (${from})`).join(", ");
}

const VALUE_SOURCE: Record<RawOrigin, ConfigValueSource> = {
  store: "store shared",
  redis: "redis",
  env: "env",
};

/**
 * Loads the service's configuration, or throws ConfigUnavailableError naming
 * every source and why it failed; the server must then exit non-zero.
 * detectMode's refusals (ENVIRONMENT missing with a store in a cluster, or
 * set outside one) and a deployed pod without workload identity throw too.
 */
export async function loadServiceConfig(options: LoadServiceConfigOptions): Promise<ConfigResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  // defineSettings() again, so a hand-written manifest gets the same checks
  // (a strict setting with no default above all). Idempotent for a built one.
  const manifest = defineSettings(options.manifest.settings);
  const detected = detectMode(env);
  const bootstrap = readBootstrapEnv(env, options.service);
  const service = bootstrap.service;
  const mode: ConfigMode = detected.mode;
  const base = { event: "config", service, mode } as const;
  const specs = new Map(manifest.settings.map((s) => [s.name, s]));

  // Env-only settings come from the environment whichever source wins.
  const envOnly = validateSettings(
    { settings: manifest.settings.filter((s) => s.source === "env") },
    env as RawSettings,
    { from: "env" },
  );
  if (!envOnly.ok) {
    throw new ConfigUnavailableError(service, [
      { source: "env", reason: "invalid", detail: problemNames(envOnly.problems, "env") },
    ]);
  }

  const result = (
    source: ConfigSource,
    settled: Settled,
    extra: {
      developer?: string;
      overridden?: string[];
      fetchedAt?: string;
      ageMs?: number;
      fallbackReason?: ConfigFailureReason;
      redisReason?: ConfigFailureReason;
    },
  ): ConfigResult => ({
    values: { ...settled.values, ...envOnly.values },
    source,
    mode,
    adopted: detected.adopted,
    storeConfigured: detected.storeConfigured,
    environment: detected.environment,
    ...(extra.developer === undefined ? {} : { developer: extra.developer }),
    overridden: extra.overridden ?? [],
    heldBack: settled.heldBack,
    ...(extra.fallbackReason === undefined ? {} : { fallbackReason: extra.fallbackReason }),
    ...(extra.redisReason === undefined ? {} : { redisReason: extra.redisReason }),
    fetchedAt: extra.fetchedAt ?? new Date(now()).toISOString(),
    ageMs: extra.ageMs ?? 0,
    service,
  });

  const attempts: ConfigAttempt[] = [];
  const record = (attempt: ConfigAttempt) => {
    attempts.push(attempt);
    // A source with nothing configured is the expected state on a laptop or
    // for the stdio plugin, so it is not a warning; a configured one failing is.
    // A store that is configured but unavailable is an error: the service is
    // about to run on a fallback.
    const level =
      attempt.reason === "not-configured"
        ? "debug"
        : attempt.source === "app-configuration"
          ? "error"
          : "warn";
    log[level](`configuration source ${attempt.source} not used: ${attempt.reason}`, {
      ...base,
      source: attempt.source,
      reason: attempt.reason,
      ...(attempt.detail ? { detail: attempt.detail } : {}),
    });
  };
  const loaded = (r: ConfigResult): ConfigResult => {
    for (const name of r.heldBack) {
      log.error(`strict setting ${name} held at its default: a fallback would have loosened it`, {
        ...base,
        source: r.source,
        setting: name,
      });
    }
    // Loud when a configured store was not used: the values are a fallback.
    const fellBack = r.storeConfigured && r.source !== "app-configuration";
    log[fellBack ? "warn" : "info"](`configuration loaded from ${r.source}`, {
      ...base,
      source: r.source,
      ...(attempts.length ? { previous: attempts[attempts.length - 1]!.reason } : {}),
      adopted: r.adopted,
      ageMs: r.ageMs,
      overridden: r.overridden,
      heldBack: r.heldBack,
      ...(r.fallbackReason ? { fallbackReason: r.fallbackReason } : {}),
      ...(r.redisReason ? { redisReason: r.redisReason } : {}),
    });
    return r;
  };

  if (detected.notice) {
    log[detected.notice.level](detected.notice.message, { ...base, adopted: detected.adopted });
  }
  if (!detected.adopted) {
    try {
      return loaded(result("env", await settle("env", env as RawSettings, "env", undefined), {}));
    } catch (err) {
      throw new ConfigUnavailableError(service, [asAttempt("env", err)]);
    }
  }

  // Only reached in an adopted start: never in a cluster without an endpoint.
  const credentials =
    options.credentials ??
    configCredentials(bootstrap, mode, {
      env,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
  const developer =
    mode === "local" && bootstrap.appConfigAccessToken !== undefined
      ? developerFromToken(bootstrap.appConfigAccessToken, mode)
      : undefined;

  /** Validates, resolves references, and applies the strict rule. Throws SourceFailed. */
  async function settle(
    source: ConfigSource,
    raw: RawSettings,
    from: RawOrigin,
    keyVault: ConfigCredentials["keyVault"],
  ): Promise<Settled> {
    const v = validateSettings(manifest, raw, { from });
    if (!v.ok) throw failed(source, "invalid", problemNames(v.problems, VALUE_SOURCE[from]));
    const values = { ...v.values };
    if (Object.keys(v.references).length > 0) {
      const resolved = await resolveReferences(v.references, {
        credential: keyVault,
        ...(options.secretClientFor ? { clientFor: options.secretClientFor } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
      Object.assign(values, resolved.resolved);
      for (const failure of resolved.failed) {
        const spec = specs.get(failure.name)!;
        const fromEnv = env[failure.name];
        if (!isUnsetValue(spec, fromEnv)) {
          // The setting's own env value stands in for an unresolvable reference.
          const one = validateSettings(
            { settings: [spec] },
            { [spec.name]: fromEnv },
            { from: "env" },
          );
          if (!one.ok) {
            // The bad value is the environment's, not the source's: say so.
            if (source === "app-configuration") {
              throw new ConfigInvalidError(service, [
                {
                  name: spec.name,
                  from: "env",
                  message: describeProblem(spec, one.problems[0]!.message, fromEnv),
                },
              ]);
            }
            throw failed(source, "invalid", problemNames(one.problems, "env"));
          }
          Object.assign(values, one.values);
          log.warn(
            `secret ${failure.name} taken from the environment: Key Vault ${failure.reason}`,
            {
              ...base,
              source,
              setting: failure.name,
              reason: failure.reason,
            },
          );
        } else if (spec.required) {
          throw failed(source, failure.reason, `${failure.name}: Key Vault ${failure.reason}`);
        } else {
          log.warn(`secret ${failure.name} left unset: Key Vault ${failure.reason}`, {
            ...base,
            source,
            setting: failure.name,
            reason: failure.reason,
          });
        }
      }
    }
    const heldBack = holdBackStrict(manifest, values, {
      storeConfigured: detected.storeConfigured,
      source,
    });
    return { values, references: v.references, heldBack };
  }

  // Redis: opened at most once, closed at the end if the loader opened it.
  let redis: RedisLike | undefined;
  let ownsRedis = false;
  const getRedis = async (): Promise<RedisLike> => {
    if (redis) return redis;
    const option = options.redis;
    if (option !== undefined && typeof option !== "function") {
      // The server's own client: watched while the loader uses it, then left as it was.
      watchRedisErrors(option);
      return (redis = option);
    }
    if (bootstrap.redisUrl === undefined) {
      throw new ConfigReadError("redis", "not-configured", "no CONFIG_REDIS_URL");
    }
    if (option === undefined) {
      throw new ConfigReadError("redis", "unavailable", "no Redis client given");
    }
    const url = bootstrap.redisUrl;
    const connecting = Promise.resolve().then(() => option(url));
    try {
      redis = await withDeadline(CONFIG_REDIS_CONNECT_TIMEOUT_MS, undefined, () => connecting);
      watchRedisErrors(redis);
    } catch (err) {
      // A client that arrives after the deadline is nobody's: close it.
      connecting.then(
        (late) => {
          watchRedisErrors(late);
          closeQuietly(late);
        },
        () => undefined,
      );
      throw classifyRedisError(err);
    }
    ownsRedis = true;
    return redis;
  };

  /**
   * The copy is trusted as far as the Redis user's ACL goes. Before it is
   * overwritten, a reference whose vault host differs from the store's for
   * the same setting is logged at error level: someone with SET on the key
   * pointed it at another vault. Best effort; a failure here is ignored.
   */
  const warnOnVaultChange = async (
    client: RedisLike,
    references: Readonly<Record<string, string>>,
  ): Promise<void> => {
    if (Object.keys(references).length === 0) return;
    try {
      const text = await withDeadline(CONFIG_REDIS_CONNECT_TIMEOUT_MS, undefined, () =>
        client.get(redisKey(detected.environment!, service)),
      );
      if (typeof text !== "string") return;
      const previous = parseLastGoodRecord(text).values;
      for (const [name, uri] of Object.entries(references)) {
        const before = previous[name];
        if (!isKeyVaultReference(before)) continue;
        const host = (u: string) => {
          try {
            return new URL(u).host;
          } catch {
            return "";
          }
        };
        if (host(before.keyVaultReference) !== host(uri)) {
          log.error(
            `the last-good copy pointed ${name} at a different Key Vault than the store does; it is being overwritten`,
            { ...base, source: "redis", setting: name },
          );
        }
      }
    } catch {
      // Nothing to compare against.
    }
  };

  let storeReason: ConfigFailureReason | undefined;
  let redisReason: ConfigFailureReason | undefined;
  try {
    // 1. App Configuration.
    try {
      if (!detected.storeConfigured || bootstrap.endpoint === undefined) {
        throw new ConfigReadError(
          "app-configuration",
          "not-configured",
          "no AZURE_APPCONFIG_ENDPOINT",
        );
      }
      // The endpoint is an environment variable: a bad one is the environment's.
      if (!serviceEndpoint(bootstrap.endpoint, "app-configuration")) {
        throw new ConfigInvalidError(service, [
          {
            name: "AZURE_APPCONFIG_ENDPOINT",
            from: "env",
            message: "AZURE_APPCONFIG_ENDPOINT is not https://<store>.azconfig.io",
          },
        ]);
      }
      if (!credentials.appConfiguration) {
        throw new ConfigReadError("app-configuration", "not-configured", "no credential");
      }
      const read = await readAppConfiguration({
        endpoint: bootstrap.endpoint,
        service,
        mode,
        ...(developer === undefined ? {} : { developer }),
        manifest,
        credential: credentials.appConfiguration,
        ...(options.appConfigClient ? { client: options.appConfigClient } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
      for (const [what, names] of [
        ["developer labels ignored for strict or secret settings", read.labelIgnored],
        ["env-only settings found in the store and ignored", read.envOnlyIgnored],
        ["store keys that are not setting names, ignored", read.invalidNames],
      ] as const) {
        if (names.length) log.warn(what, { ...base, source: "app-configuration", settings: names });
      }
      const raw = read.raw;
      const overridden = [...read.overridden];
      let checked = validateSettings(manifest, raw, { from: "store" });
      // The caller's own label never locks them out: an invalid labelled
      // value is reported and the shared value is used instead.
      for (const problem of checked.problems) {
        if (!overridden.includes(problem.name)) continue;
        log.error(
          `developer label for ${problem.name} is invalid and ignored; the shared value is used`,
          {
            ...base,
            source: "app-configuration",
            setting: problem.name,
            from: "store label",
            detail: describeProblem(specs.get(problem.name), problem.message, raw[problem.name]),
          },
        );
        const shared = read.shadowed[problem.name];
        if (shared === undefined) delete raw[problem.name];
        else raw[problem.name] = shared;
        overridden.splice(overridden.indexOf(problem.name), 1);
      }
      if (overridden.length !== read.overridden.length) {
        checked = validateSettings(manifest, raw, { from: "store" });
      }
      if (!checked.ok) {
        throw new ConfigInvalidError(
          service,
          checked.problems.map((p) => ({
            name: p.name,
            from: "store shared" as const,
            ...(mode === "local" ? { origin: "shared" as const } : {}),
            message: describeProblem(specs.get(p.name), p.message, raw[p.name]),
          })),
        );
      }
      const settled = await settle("app-configuration", raw, "store", credentials.keyVault);
      const fetchedAt = new Date(now()).toISOString();
      try {
        const client = await getRedis();
        await warnOnVaultChange(client, settled.references);
        await saveLastGood(client, manifest, {
          service,
          environment: detected.environment!,
          ...(developer === undefined ? {} : { developer }),
          fetchedAt,
          etag: read.etag,
          values: settled.values,
          references: settled.references,
        });
      } catch (err) {
        const e = classifyRedisFailure(redis, err);
        log.warn(`last-good copy not saved: ${e.reason}`, {
          ...base,
          source: "redis",
          reason: e.reason,
          ...(e.detail ? { detail: e.detail } : {}),
        });
      }
      return loaded(
        result("app-configuration", settled, {
          ...(developer === undefined ? {} : { developer }),
          overridden,
          fetchedAt,
        }),
      );
    } catch (err) {
      if (err instanceof ConfigInvalidError) throw err;
      const attempt = asAttempt("app-configuration", err);
      // The store answered and something it holds is wrong: refuse, never fall back.
      if (attempt.reason === "invalid") {
        throw new ConfigInvalidError(service, [
          {
            name: "configuration",
            from: "store shared",
            message: attempt.detail ?? "the store's answer is invalid",
          },
        ]);
      }
      record(attempt);
      storeReason = attempt.reason;
    }

    // 2. The Redis last-good copy, only behind a configured store. With no
    // store the environment is the primary source and is honoured exactly
    // (strict settings included), so a copy must not stand in front of it:
    // no read, no write, no factory call.
    try {
      if (!detected.storeConfigured) {
        throw new ConfigReadError("redis", "not-configured", "no store configured");
      }
      const copy = await readLastGood(await getRedis(), {
        service,
        environment: detected.environment!,
        mode,
        developer,
      });
      const settled = await settle("redis", copy.values, "redis", credentials.keyVault);
      const fetched = Date.parse(copy.fetchedAt);
      return loaded(
        result("redis", settled, {
          ...(copy.developer === undefined ? {} : { developer: copy.developer }),
          fetchedAt: copy.fetchedAt,
          ...(storeReason ? { fallbackReason: storeReason } : {}),
          ageMs: Number.isFinite(fetched) ? Math.max(0, now() - fetched) : 0,
        }),
      );
    } catch (err) {
      const attempt = asAttempt("redis", err);
      record(attempt);
      redisReason = attempt.reason;
    }

    // 3. Environment variables.
    try {
      return loaded(
        result("env", await settle("env", env as RawSettings, "env", undefined), {
          ...(storeReason ? { fallbackReason: storeReason } : {}),
          ...(redisReason ? { redisReason } : {}),
        }),
      );
    } catch (err) {
      record(asAttempt("env", err));
    }

    // 4. Refuse to start.
    throw new ConfigUnavailableError(service, attempts);
  } finally {
    // An owned client keeps the kit's listener after closing, so a late
    // error event cannot crash the process; a given one gets it removed.
    if (ownsRedis && redis) closeQuietly(redis);
    else if (redis) unwatchRedisErrors(redis);
  }
}

/** Closes a client without waiting and without throwing. disconnect() closes at once; quit() waits on the server. */
function closeQuietly(client: RedisLike | undefined): void {
  try {
    if (client?.disconnect) client.disconnect();
    else void Promise.resolve(client?.quit?.()).catch(() => undefined);
  } catch {
    // Closing is best effort.
  }
}
