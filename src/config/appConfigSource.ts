import { createHash } from "node:crypto";
import { McpKitError } from "../util/errors.js";
import {
  azureAppConfigClient,
  type AppConfigClientLike,
  type AppConfigItem,
} from "./azureClients.js";
import { appConfigKey, developerLabel } from "./contract.js";
import { requireServiceEndpoint } from "./endpoints.js";
import type { TokenCredentialLike } from "./credentials.js";
import {
  isSettingName,
  isUnsetValue,
  type RawSettingValue,
  type SettingSpec,
  type SettingsManifest,
} from "./manifest.js";
import type { ConfigMode } from "./mode.js";
import { ConfigReadError, classifyReadError, withDeadline } from "./readError.js";

/*
 * Read one service's keys from an App Configuration store.
 *
 * Label precedence, local mode only: the shared (unlabelled) value, with the
 * developer's `dev:<oid>` value over it where that holds a value. A strict
 * setting and a secret always take the shared value: a labelled value for
 * either, blank or not, is reported in `labelIgnored` and ignored, so a label
 * can neither loosen a safety switch nor point a developer's service at
 * another vault. Deployed mode only ever sends the unlabelled filter, so a
 * labelled value in a deployed store is invisible.
 */

/** The label filter App Configuration uses for "no label". */
export const UNLABELLED = "\0";
const KEY_VAULT_REF_CONTENT_TYPE = "application/vnd.microsoft.appconfig.keyvaultref+json";
const DEFAULT_TIMEOUT_MS = 5_000;

export interface ReadAppConfigurationOptions {
  /** Checked before anything is sent: https://<store>.azconfig.io (public cloud only). */
  endpoint: string;
  service: string;
  mode: ConfigMode;
  /** Local mode only: the oid whose labelled values are read. Refused when deployed. */
  developer?: string;
  manifest: SettingsManifest;
  /** Needed unless `client` is given. */
  credential?: TokenCredentialLike;
  signal?: AbortSignal;
  /** A fake in tests; the REST client otherwise. */
  client?: AppConfigClientLike;
  /** Passed to the REST client when `client` is not given. */
  fetchImpl?: typeof fetch;
  /** Total deadline for the whole read, both label filters. Default 5 s. */
  timeoutMs?: number;
}

export interface AppConfigurationRead {
  /**
   * By setting name, on a null-prototype object. A secret held as a
   * reference is `{ keyVaultReference }`.
   */
  raw: Record<string, RawSettingValue>;
  /** A digest of every key, label and etag used. */
  etag: string;
  /** Settings whose value came from the developer's label. */
  overridden: string[];
  /** Strict and secret settings that had a labelled value (blank or not), ignored. */
  labelIgnored: string[];
  /** Env-only settings found in the store, dropped unread. */
  envOnlyIgnored: string[];
  /** Keys whose name is not a setting name (`__proto__`, a lower-case name), dropped. */
  invalidNames: string[];
  /**
   * For each overridden setting, the shared value the label replaced
   * (undefined where there was none). Lets the loader drop an invalid label
   * and fall back to the shared value. Null-prototype.
   */
  shadowed: Record<string, RawSettingValue>;
}

function toRaw(item: AppConfigItem): RawSettingValue {
  const contentType = item.contentType?.toLowerCase() ?? "";
  if (contentType.startsWith(KEY_VAULT_REF_CONTENT_TYPE)) {
    try {
      const uri = (JSON.parse(item.value ?? "") as { uri?: unknown }).uri;
      return { keyVaultReference: typeof uri === "string" ? uri : "" };
    } catch {
      // An unreadable reference fails validation as "not a vault secret URI".
      return { keyVaultReference: "" };
    }
  }
  return item.value ?? "";
}

function note(list: string[], name: string): void {
  if (!list.includes(name)) list.push(name);
}

/**
 * Reads the service's keys. Throws ConfigReadError: `invalid` (an endpoint
 * not of the accepted form, before anything is sent), `not-configured`,
 * `unreachable`, `unauthorized`, `not-found` (no shared key for the service)
 * or `timeout`. Settings marked `source: "env"` are dropped as they arrive
 * and never returned.
 */
export async function readAppConfiguration(
  options: ReadAppConfigurationOptions,
): Promise<AppConfigurationRead> {
  const { service, mode, manifest } = options;
  // First, before a client exists or a token is read.
  requireServiceEndpoint(options.endpoint, "app-configuration");
  if (mode !== "local" && options.developer !== undefined) {
    throw new McpKitError("A developer label is never read when deployed.");
  }
  const devLabel =
    mode === "local" && options.developer !== undefined
      ? developerLabel(options.developer)
      : undefined;
  const prefix = appConfigKey(service, "X").slice(0, -1); // "<service>/"
  const specs = new Map<string, SettingSpec>(manifest.settings.map((s) => [s.name, s]));
  const client =
    options.client ??
    (options.credential
      ? azureAppConfigClient(options.endpoint, options.credential, {
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        })
      : undefined);
  if (!client) throw new ConfigReadError("app-configuration", "not-configured", "no credential");

  const list = async (labelFilter: string, signal: AbortSignal) => {
    const items: AppConfigItem[] = [];
    for await (const item of client.listSettings({
      keyFilter: `${prefix}*`,
      labelFilter,
      signal,
    })) {
      // The filter is the store's job; these checks make a wrong answer harmless.
      if (!item.key.startsWith(prefix)) continue;
      const label = item.label ?? "";
      if (labelFilter === UNLABELLED ? label !== "" : label !== labelFilter) continue;
      items.push(item);
    }
    return items;
  };

  let sharedItems: AppConfigItem[];
  let devItems: AppConfigItem[];
  try {
    [sharedItems, devItems] = await withDeadline(
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      options.signal,
      (signal) =>
        Promise.all([
          list(UNLABELLED, signal),
          devLabel ? list(devLabel, signal) : Promise.resolve([]),
        ]),
    );
  } catch (err) {
    throw classifyReadError("app-configuration", err);
  }
  if (sharedItems.length === 0) {
    throw new ConfigReadError("app-configuration", "not-found", `no keys under ${prefix}`);
  }

  const result: AppConfigurationRead = {
    raw: Object.create(null) as Record<string, RawSettingValue>,
    etag: "",
    overridden: [],
    shadowed: Object.create(null) as Record<string, RawSettingValue>,
    labelIgnored: [],
    envOnlyIgnored: [],
    invalidNames: [],
  };
  const used: AppConfigItem[] = [];
  /** The setting name of an item, or undefined when it is dropped (and reported). */
  const nameOf = (item: AppConfigItem): string | undefined => {
    const name = item.key.slice(prefix.length);
    if (!isSettingName(name)) {
      note(result.invalidNames, name);
      return undefined;
    }
    if (specs.get(name)?.source === "env") {
      note(result.envOnlyIgnored, name);
      return undefined;
    }
    return name;
  };

  for (const item of sharedItems) {
    const name = nameOf(item);
    if (name === undefined) continue;
    result.raw[name] = toRaw(item);
    used.push(item);
  }
  for (const item of devItems) {
    const name = nameOf(item);
    if (name === undefined) continue;
    const spec = specs.get(name);
    // Strict and secret settings never take a label, blank or not.
    if (spec?.strict || spec?.secret) {
      note(result.labelIgnored, name);
      continue;
    }
    const value = toRaw(item);
    const unset = spec
      ? isUnsetValue(spec, value)
      : typeof value === "string" && value.trim() === "";
    if (unset) continue; // a blank label is no override: the shared value stands
    result.shadowed[name] = result.raw[name];
    result.raw[name] = value;
    result.overridden.push(name);
    used.push(item);
  }

  const digest = createHash("sha256");
  for (const line of used.map((i) => `${i.key}\n${i.label ?? ""}\n${i.etag ?? ""}`).sort()) {
    digest.update(line).update("\n\n");
  }
  result.etag = digest.digest("hex");
  return result;
}
