import { McpKitError } from "../util/errors.js";

/*
 * The settings manifest. A setting is something a service reads
 * from its environment; a constant in code (OAuth scopes, write allow-lists,
 * API URLs) is not a setting and never appears here.
 *
 * A manifest names every setting, its type, its default, and three flags:
 *   secret  the value may be a Key Vault reference, and is never cached or logged
 *   strict  a safety switch: no developer label and no fallback source may loosen it
 *   source  "env" marks a setting never read from the store or cached (a
 *           stdio-only credential); "store" (the default) is everything else
 */

export type SettingType = "string" | "int" | "bool" | "enum" | "csv" | "url";
export type SettingValue = string | number | boolean | readonly string[];

export interface SettingSpec {
  /** The environment variable name, which is also the store key's suffix. */
  name: string;
  type: SettingType;
  /** Allowed values, required for (and only for) `enum`. */
  values?: readonly string[];
  /** Inclusive bounds for `int`. */
  min?: number;
  max?: number;
  /** Used when no source has a value. Never allowed on a secret. */
  default?: SettingValue;
  /** Missing everywhere, with no default, fails the source. */
  required: boolean;
  secret: boolean;
  /** A safety switch. Needs a default; never a secret or env-only. */
  strict?: boolean;
  /** Default "store". */
  source?: "store" | "env";
  /**
   * `string` and `csv` only. An empty value is a real value (`""`, or an
   * empty list), not "unset". Without it, a blank value from any source
   * (store, developer label, Redis copy, env) counts as unset.
   */
  allowEmpty?: boolean;
}

export interface SettingsManifest {
  readonly settings: readonly Readonly<SettingSpec>[];
}

/** How the store hands back a secret it has not resolved. */
export interface KeyVaultReference {
  keyVaultReference: string;
}

/** One raw value, as a source supplies it. */
export type RawSettingValue = string | KeyVaultReference | undefined;
export type RawSettings = Readonly<Record<string, RawSettingValue>>;

/** Where a raw map came from, which decides what is reported and what is ignored. */
export type RawOrigin = "store" | "redis" | "env";

export interface SettingProblem {
  name: string;
  kind: "missing" | "invalid";
  /** Names the setting and the rule. Never contains a value. */
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  /** Coerced values. A secret held as a reference is absent here. */
  values: Record<string, SettingValue>;
  /** Secret settings whose value is a Key Vault reference, by name. */
  references: Record<string, string>;
  problems: SettingProblem[];
  /** From the store or Redis: names the manifest does not list. Not fatal. */
  unknown: string[];
  /** From the store or Redis: env-only names that were present and ignored. */
  envOnlyIgnored: string[];
}

const NAME = /^[A-Z][A-Z0-9_]*$/;

/** True for an environment variable name: upper case, digits and underscores. */
export function isSettingName(name: string): boolean {
  return NAME.test(name);
}
const KEY_VAULT_SECRET_URI =
  /^https:\/\/[a-z0-9-]{3,24}\.vault\.azure\.net\/secrets\/[A-Za-z0-9-]{1,127}(\/[A-Za-z0-9]{32})?\/?$/;

export function isKeyVaultReference(value: unknown): value is KeyVaultReference {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as KeyVaultReference).keyVaultReference === "string"
  );
}

/** True for an https Key Vault secret URI, optionally versioned. */
export function isKeyVaultSecretUri(uri: string): boolean {
  return KEY_VAULT_SECRET_URI.test(uri);
}

function settingSource(spec: SettingSpec): "store" | "env" {
  return spec.source ?? "store";
}

/**
 * What a value looks like, without saying what it is: "a number", "an
 * upper-case word", "a mixed-case word", "a lower-case word", or its length.
 * Used in problem messages, which never carry a value.
 */
export function valueShape(value: string): string {
  if (/^\d+$/.test(value)) return "a number";
  if (/^[A-Z]+$/.test(value)) return "an upper-case word";
  if (/^[a-z]+$/.test(value)) return "a lower-case word";
  if (/^[A-Za-z]+$/.test(value)) return "a mixed-case word";
  return `${value.length} characters`;
}

/** Coerces one trimmed string (blank only for an allowEmpty setting). Returns an error phrase or the value. */
function coerce(spec: SettingSpec, value: string): { value: SettingValue } | { error: string } {
  switch (spec.type) {
    case "string":
      return { value };
    case "int": {
      const n = Number(value);
      if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(n))
        return { error: "must be an integer" };
      if (spec.min !== undefined && n < spec.min) return { error: `must be at least ${spec.min}` };
      if (spec.max !== undefined && n > spec.max) return { error: `must be at most ${spec.max}` };
      return { value: n };
    }
    case "bool":
      if (value === "true") return { value: true };
      if (value === "false") return { value: false };
      // loadServerEnv reads anything but "true" as off; the manifest refuses
      // it instead, so name what was found (its shape, never the value).
      return {
        error:
          'must be exactly "true" or "false" (lower case)' +
          (spec.secret ? "" : `; got ${valueShape(value)}`),
      };
    case "enum":
      return spec.values?.includes(value)
        ? { value }
        : { error: `must be one of ${(spec.values ?? []).join("|")}` };
    case "csv":
      return {
        value: value
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      };
    case "url": {
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        return { error: "must be an absolute URL" };
      }
      if (url.protocol !== "https:" && url.protocol !== "http:") {
        return { error: "must be an http or https URL" };
      }
      return { value };
    }
  }
}

/**
 * True when a raw value means "no value here": absent, or a blank string on
 * a setting without `allowEmpty`. Terraform creates a store key with an empty
 * value where the manifest default applies, because a key cannot be both
 * absent and Terraform-managed. The same rule decides developer labels: a
 * blank labelled value is no override, so the shared value is used, not the
 * default. A Key Vault reference is always a value.
 */
export function isUnsetValue(spec: SettingSpec, value: RawSettingValue): boolean {
  if (value === undefined) return true;
  if (typeof value !== "string") return false;
  return value.trim() === "" && !spec.allowEmpty;
}

/** The string form a value round-trips through (store, env, Redis). */
export function settingToString(spec: SettingSpec, value: SettingValue): string {
  if (spec.type === "csv") return (value as readonly string[]).join(",");
  return String(value);
}

function defaultMatchesType(spec: SettingSpec, value: SettingValue): boolean {
  if (spec.type === "csv") {
    return Array.isArray(value) && value.every((v) => typeof v === "string");
  }
  if (
    typeof value !== (spec.type === "int" ? "number" : spec.type === "bool" ? "boolean" : "string")
  ) {
    return false;
  }
  const result = coerce(spec, settingToString(spec, value));
  return "value" in result;
}

/**
 * Checks a manifest once, at definition, so a mistake in it fails the
 * server's own tests rather than a start-up in an environment.
 */
export function defineSettings(settings: readonly SettingSpec[]): SettingsManifest {
  const seen = new Set<string>();
  const fail = (name: string, rule: string): never => {
    throw new McpKitError(`Settings manifest: ${name} ${rule}.`);
  };
  for (const spec of settings) {
    if (!NAME.test(spec.name))
      fail(JSON.stringify(spec.name), "is not an environment variable name");
    if (seen.has(spec.name)) fail(spec.name, "is listed twice");
    seen.add(spec.name);
    if (spec.type === "enum" && !spec.values?.length) fail(spec.name, "is an enum with no values");
    if (spec.type !== "enum" && spec.values !== undefined)
      fail(spec.name, "has values but is not an enum");
    if (spec.type !== "int" && (spec.min !== undefined || spec.max !== undefined)) {
      fail(spec.name, "has bounds but is not an int");
    }
    if (spec.secret && spec.default !== undefined)
      fail(spec.name, "is a secret and may not have a default");
    if (spec.default !== undefined && !defaultMatchesType(spec, spec.default)) {
      fail(spec.name, `has a default that is not a valid ${spec.type}`);
    }
    if (spec.allowEmpty && spec.type !== "string" && spec.type !== "csv") {
      fail(spec.name, "allows empty but is not a string or csv");
    }
    if (spec.strict) {
      // A strict secret cannot pass: it needs a default, and a secret may
      // not have one (above).
      if (spec.default === undefined)
        fail(spec.name, "is strict and needs a default to hold back to");
      if (settingSource(spec) === "env") fail(spec.name, "is strict and may not be env-only");
    }
  }
  return { settings: settings.map((s) => Object.freeze({ ...s })) };
}

/**
 * Coerces and checks a raw map against the manifest. Never throws on a bad
 * value: every problem is returned, named, and never carries the value.
 *
 * - A `secret` may be given as a Key Vault reference; it lands in
 *   `references`, not `values`. A reference for a non-secret is invalid.
 * - From the store or Redis (`from`), names the manifest does not list are
 *   reported in `unknown`, env-only names are reported in `envOnlyIgnored`
 *   and ignored, and env-only settings are not required (they are read from
 *   the environment whichever source wins).
 * - From env (the default), the rest of the environment is not reported.
 * - An empty or whitespace value counts as unset, for every type and from
 *   every source, unless the setting has `allowEmpty` (see isUnsetValue).
 */
export function validateSettings(
  manifest: SettingsManifest,
  raw: RawSettings,
  options: { from?: RawOrigin } = {},
): ValidationResult {
  const from = options.from ?? "env";
  const result: ValidationResult = {
    ok: true,
    values: {},
    references: {},
    problems: [],
    unknown: [],
    envOnlyIgnored: [],
  };
  const known = new Set(manifest.settings.map((s) => s.name));
  if (from !== "env") {
    for (const name of Object.keys(raw)) if (!known.has(name)) result.unknown.push(name);
  }
  const problem = (name: string, kind: SettingProblem["kind"], message: string) => {
    result.problems.push({ name, kind, message });
  };

  for (const spec of manifest.settings) {
    const envOnly = settingSource(spec) === "env";
    const value = raw[spec.name];
    if (envOnly && from !== "env") {
      if (value !== undefined) result.envOnlyIgnored.push(spec.name);
      continue;
    }
    if (isKeyVaultReference(value)) {
      if (!spec.secret) {
        problem(
          spec.name,
          "invalid",
          `${spec.name} is not a secret and may not be a Key Vault reference`,
        );
      } else if (!isKeyVaultSecretUri(value.keyVaultReference)) {
        problem(
          spec.name,
          "invalid",
          `${spec.name} has a Key Vault reference that is not a vault secret URI`,
        );
      } else {
        result.references[spec.name] = value.keyVaultReference;
      }
      continue;
    }
    if (isUnsetValue(spec, value)) {
      if (spec.default !== undefined) result.values[spec.name] = spec.default;
      else if (spec.required)
        problem(spec.name, "missing", `${spec.name} is required and has no value`);
      continue;
    }
    // A string here: non-blank, or blank on an allowEmpty string or csv,
    // which coerces to "" or an empty list.
    const coerced = coerce(spec, (value as string).trim());
    if ("error" in coerced) problem(spec.name, "invalid", `${spec.name} ${coerced.error}`);
    else result.values[spec.name] = coerced.value;
  }
  result.ok = result.problems.length === 0;
  return result;
}
