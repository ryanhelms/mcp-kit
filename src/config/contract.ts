import { McpKitError } from "../util/errors.js";
import {
  isKeyVaultReference,
  settingToString,
  type KeyVaultReference,
  type SettingsManifest,
  type SettingValue,
} from "./manifest.js";
import { CONFIG_ENVIRONMENTS, type ConfigEnvironment, type ConfigMode } from "./mode.js";

/*
 * The configuration contract shared by the loader, the store's
 * infrastructure (Terraform) and the services that adopt it.
 * docs/config-source.md is its prose form.
 */

/** Where a start-up's configuration came from. */
export type ConfigSource = "app-configuration" | "redis" | "env";

/**
 * Why a source was not used. The App Configuration and Redis reads produce
 * the first five; `invalid` is a value that failed the manifest; `rejected`
 * is a Redis copy for another developer; `not-configured` is a source with no
 * endpoint or URL for this start.
 */
export type ConfigFailureReason =
  | "unreachable"
  | "unauthorized"
  | "not-found"
  | "timeout"
  | "unavailable"
  | "invalid"
  | "rejected"
  | "not-configured";

export interface ConfigAttempt {
  source: ConfigSource;
  reason: ConfigFailureReason;
  /** Names settings and causes only. Never a value, a token or a secret. */
  detail?: string;
}

/** What the loader hands a server. */
export interface ConfigResult {
  /** Coerced values, secrets resolved, env-only settings merged in. */
  values: Record<string, SettingValue>;
  source: ConfigSource;
  mode: ConfigMode;
  /** False in a cluster where the store is not switched on (no endpoint). */
  adopted: boolean;
  /** AZURE_APPCONFIG_ENDPOINT was set for this start. */
  storeConfigured: boolean;
  /** Undefined only when not adopted and ENVIRONMENT names no deployed environment. */
  environment: ConfigEnvironment | undefined;
  /** Local mode only: the developer whose labelled values were read. */
  developer?: string;
  /** Settings taken from the developer's label rather than the shared value. */
  overridden: string[];
  /** Strict settings held at their default because a fallback would have loosened them. */
  heldBack: string[];
  /**
   * Why a configured store was not the source (unreachable, timeout,
   * unauthorized, not-found, not-configured). Absent when the store was the
   * source, or when the start is not adopted.
   */
  fallbackReason?: ConfigFailureReason;
  /**
   * Why the Redis copy was not the source, when the environment was:
   * not-configured (no store or no URL), not-found, unauthorized, rejected …
   */
  redisReason?: ConfigFailureReason;
  /** ISO 8601: when the values were read from the store. */
  fetchedAt: string;
  /** Age of the values at start: 0 from the store or env, the copy's age from Redis. */
  ageMs: number;
  service: string;
}

/** Every source failed: the service must not start. */
export class ConfigUnavailableError extends McpKitError {
  readonly service: string;
  readonly attempts: readonly ConfigAttempt[];

  constructor(service: string, attempts: readonly ConfigAttempt[]) {
    const tried = attempts
      .map((a) => `${a.source}: ${a.reason}${a.detail ? ` (${a.detail})` : ""}`)
      .join("; ");
    super(
      `No usable configuration for ${service}. Tried ${tried || "nothing"}.`,
      "Fix the first source listed, or set the named settings in the environment.",
    );
    this.name = "ConfigUnavailableError";
    this.service = service;
    this.attempts = attempts;
  }
}

/**
 * Bootstrap variables, read only from the environment and never from the
 * store. None is set by hand on localhost: dev-env and dev:up supply them.
 */
export interface BootstrapEnv {
  /** AZURE_APPCONFIG_ENDPOINT. Unset: the store is skipped. */
  endpoint: string | undefined;
  /** CONFIG_REDIS_URL. Unset: the Redis last-good copy is skipped. */
  redisUrl: string | undefined;
  /** CONFIG_SERVICE, or the server's own default. */
  service: string;
  /** ENVIRONMENT, as set. detectMode decides what it means. */
  environment: string | undefined;
  /** Local mode only: a short-lived token for the App Configuration audience. */
  appConfigAccessToken: string | undefined;
  /** Local mode only: a short-lived token for the Key Vault audience. */
  keyVaultAccessToken: string | undefined;
}

const SERVICE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SETTING = /^[A-Z][A-Z0-9_]*$/;
const OID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function assertService(service: string, what = "service name"): void {
  if (!SERVICE.test(service)) {
    throw new McpKitError(
      `The ${what} must be lower-case letters, digits and hyphens, got ${JSON.stringify(service)}.`,
    );
  }
}

function present(value: string | undefined): string | undefined {
  const v = value?.trim();
  return v ? v : undefined;
}

/** Reads the bootstrap variables. `defaultService` is the server's own name. */
export function readBootstrapEnv(env: NodeJS.ProcessEnv, defaultService: string): BootstrapEnv {
  const fromEnv = present(env.CONFIG_SERVICE);
  const service = fromEnv ?? defaultService;
  assertService(service, fromEnv ? "CONFIG_SERVICE" : "service name");
  return {
    endpoint: present(env.AZURE_APPCONFIG_ENDPOINT),
    redisUrl: present(env.CONFIG_REDIS_URL),
    service,
    environment: present(env.ENVIRONMENT),
    appConfigAccessToken: present(env.AZURE_APPCONFIG_ACCESS_TOKEN),
    keyVaultAccessToken: present(env.AZURE_KEYVAULT_ACCESS_TOKEN),
  };
}

/** The App Configuration key for one setting: `<service>/<NAME>`. */
export function appConfigKey(service: string, name: string): string {
  assertService(service);
  if (!SETTING.test(name)) {
    throw new McpKitError(
      `A setting name must be an environment variable name, got ${JSON.stringify(name)}.`,
    );
  }
  return `${service}/${name}`;
}

/** The label holding one developer's values in the local store: `dev:<oid>`, lower case. */
export function developerLabel(oid: string): string {
  const id = oid.toLowerCase();
  if (!OID.test(id)) throw new McpKitError("A developer label needs an Entra object id (a GUID).");
  return `dev:${id}`;
}

/** The Redis key of a service's last-good copy: `config:v1:<environment>:<service>`. */
export function redisKey(environment: ConfigEnvironment, service: string): string {
  if (!CONFIG_ENVIRONMENTS.includes(environment)) {
    throw new McpKitError(`Unknown configuration environment ${JSON.stringify(environment)}.`);
  }
  assertService(service);
  return `config:v1:${environment}:${service}`;
}

/** The Redis last-good record, version 1. */
export interface LastGoodRecord {
  v: 1;
  service: string;
  environment: ConfigEnvironment;
  /** Local mode only: whose labelled values this copy holds. */
  developer?: string;
  fetchedAt: string;
  etag: string;
  /** String forms; a secret is its reference, never its value; env-only settings absent. */
  values: Record<string, string | KeyVaultReference>;
}

export interface LastGoodInput {
  service: string;
  environment: ConfigEnvironment;
  developer?: string;
  fetchedAt: string;
  etag: string;
  values: Readonly<Record<string, SettingValue>>;
  references: Readonly<Record<string, string>>;
}

/**
 * The bytes written to Redis. Built from the manifest, not from the input
 * map, so only store-sourced settings are written: a secret only as its Key
 * Vault reference (a secret held as a plain value is left out), and an
 * env-only setting never.
 */
export function serialiseLastGood(manifest: SettingsManifest, input: LastGoodInput): string {
  const values: LastGoodRecord["values"] = {};
  for (const spec of manifest.settings) {
    if ((spec.source ?? "store") === "env") continue;
    if (spec.secret) {
      const ref = input.references[spec.name];
      if (ref !== undefined) values[spec.name] = { keyVaultReference: ref };
      continue;
    }
    const value = input.values[spec.name];
    if (value !== undefined) values[spec.name] = settingToString(spec, value);
  }
  const record: LastGoodRecord = {
    v: 1,
    service: input.service,
    environment: input.environment,
    ...(input.developer === undefined ? {} : { developer: input.developer }),
    fetchedAt: input.fetchedAt,
    etag: input.etag,
    values,
  };
  return JSON.stringify(record);
}

/** Parses and shape-checks a record read from Redis. Throws McpKitError on any mismatch. */
export function parseLastGoodRecord(text: string): LastGoodRecord {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new McpKitError("The last-good copy is not JSON.");
  }
  const r = data as Partial<LastGoodRecord> | null;
  const bad = (what: string): never => {
    throw new McpKitError(`The last-good copy has ${what}.`);
  };
  if (typeof r !== "object" || r === null || Array.isArray(r)) bad("no record");
  if (r!.v !== 1) bad("an unknown version");
  if (typeof r!.service !== "string" || !SERVICE.test(r!.service)) bad("a bad service");
  if (!CONFIG_ENVIRONMENTS.includes(r!.environment as ConfigEnvironment)) bad("a bad environment");
  if (r!.developer !== undefined && (typeof r!.developer !== "string" || !OID.test(r!.developer))) {
    bad("a bad developer");
  }
  if (typeof r!.fetchedAt !== "string") bad("no fetchedAt");
  if (typeof r!.etag !== "string") bad("no etag");
  const values = r!.values;
  if (typeof values !== "object" || values === null || Array.isArray(values)) bad("no values");
  for (const value of Object.values(values!)) {
    if (typeof value !== "string" && !isKeyVaultReference(value))
      bad("a value that is not a string");
  }
  return {
    v: 1,
    service: r!.service!,
    environment: r!.environment!,
    ...(r!.developer === undefined ? {} : { developer: r!.developer }),
    fetchedAt: r!.fetchedAt!,
    etag: r!.etag!,
    values: values!,
  };
}
