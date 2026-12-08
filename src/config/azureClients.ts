import type { TokenSource } from "../auth/tokenSource.js";
import { parseLinkHeader } from "../catalog/paginate.js";
import { VendorClient } from "../client/vendorClient.js";
import { McpKitError } from "../util/errors.js";
import type { TokenCredentialLike } from "./credentials.js";
import { requireServiceEndpoint } from "./endpoints.js";
import { ConfigReadError } from "./readError.js";

/*
 * The two Azure REST APIs the loader reads, on the kit's
 * own VendorClient (origin guard, redirects refused, the HTTP policy) and
 * with no Azure SDK. Everything else in src/config talks to the two
 * interfaces below, and every test of the loader uses a fake of them.
 *
 *   App Configuration  GET {endpoint}/kv?key=&label=&api-version=   (Link-header paging)
 *   Key Vault          GET {vault}/secrets/{name}/{version}?api-version=
 */

export const APP_CONFIGURATION_API_VERSION = "2023-11-01";
export const KEY_VAULT_API_VERSION = "7.5";
/** A bound on pages, so a looping next link cannot hold a start open. */
const MAX_PAGES = 100;

/** One setting as the store returns it. */
export interface AppConfigItem {
  key: string;
  /** Undefined or null for the unlabelled (shared) value. */
  label?: string | null;
  value?: string | null;
  contentType?: string | null;
  etag?: string | null;
}

export interface AppConfigClientLike {
  /** `labelFilter` is "\0" for unlabelled values, or one exact label. */
  listSettings(options: {
    keyFilter: string;
    labelFilter: string;
    signal: AbortSignal;
  }): AsyncIterable<AppConfigItem>;
}

/** Writes one labelled value, for the `mcp-kit-config` CLI only. */
export interface AppConfigWriterLike {
  setSetting(options: {
    key: string;
    label: string;
    value: string;
    signal: AbortSignal;
  }): Promise<void>;
  deleteSetting(options: { key: string; label: string; signal: AbortSignal }): Promise<void>;
}

export interface SecretClientLike {
  getSecret(
    name: string,
    options: { version?: string; signal: AbortSignal },
  ): Promise<{ value?: string | null }>;
}

export interface RestClientOptions {
  fetchImpl?: typeof fetch;
  /** Per-request deadline inside the loader's overall one. Default 5 s. */
  deadlineMs?: number;
}

/**
 * A TokenSource for one scope and one request: VendorClient asks it only
 * after the origin guard passed, and the token request ends with the read's
 * own deadline, through `signal`.
 */
function tokenSourceFor(
  credential: TokenCredentialLike,
  scope: string,
  source: "app-configuration" | "key-vault",
  signal: AbortSignal,
): TokenSource {
  return {
    async getAccessToken() {
      signal.throwIfAborted();
      const token = await credential.getToken(scope, { abortSignal: signal });
      if (!token) throw new ConfigReadError(source, "unauthorized", "no token");
      return token.token;
    },
    describe: () => ({ expiresAt: null, scope, origin: "request" }),
  };
}

/** A non-2xx answer, as the reason classifier reads it. The body is not kept. */
function statusError(input: { status: number }): Error {
  return Object.assign(new McpKitError(`HTTP ${input.status}`), {
    name: "RestError",
    statusCode: input.status,
  });
}

interface KvPage {
  items?: {
    key?: unknown;
    label?: unknown;
    value?: unknown;
    content_type?: unknown;
    etag?: unknown;
  }[];
  "@nextLink"?: unknown;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/**
 * An App Configuration client over REST. The endpoint is checked before any
 * token is read: only `https://<store>.azconfig.io` (public cloud only).
 */
export function azureAppConfigClient(
  endpoint: string,
  credential: TokenCredentialLike,
  options: RestClientOptions = {},
): AppConfigClientLike {
  const { origin, scope } = requireServiceEndpoint(endpoint, "app-configuration");
  return {
    async *listSettings({ keyFilter, labelFilter, signal }) {
      // One client per listing, so its token request carries this listing's signal.
      const client = new VendorClient({
        vendorLabel: "App Configuration",
        baseUrl: origin,
        auth: tokenSourceFor(credential, scope, "app-configuration", signal),
        accept: "application/vnd.microsoft.appconfig.kvset+json, application/problem+json",
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        deadlineMs: options.deadlineMs ?? 5_000,
        mapError: statusError,
      });
      let path: string | undefined = "/kv";
      let query: Record<string, string> | undefined = {
        key: keyFilter,
        label: labelFilter,
        "api-version": APP_CONFIGURATION_API_VERSION,
      };
      for (let page = 0; path !== undefined; page++) {
        if (page >= MAX_PAGES) {
          throw new ConfigReadError("app-configuration", "unreachable", "too many pages");
        }
        // client.url() is the origin guard: a next link on another origin is
        // refused before the token is read.
        let url: URL;
        try {
          url = client.url(path, query);
        } catch {
          throw new ConfigReadError("app-configuration", "invalid", "next link to another origin");
        }
        const res = await client.requestWithResponse<KvPage>(url.href, { signal });
        for (const item of res.data?.items ?? []) {
          const key = str(item.key);
          if (key === null) continue;
          yield {
            key,
            label: str(item.label),
            value: str(item.value),
            contentType: str(item.content_type),
            etag: str(item.etag),
          };
        }
        const next =
          parseLinkHeader(res.headers.get("link")).next ??
          str(res.data?.["@nextLink"]) ??
          undefined;
        path = next ? new URL(next, origin).href : undefined;
        query = undefined; // the next link carries its own query
      }
    },
  };
}

/**
 * A factory of Key Vault clients over REST, one per vault. A vault URL is
 * checked before any token is read: only `https://<vault>.vault.azure.net`
 * (public cloud only).
 */
export function azureSecretClients(
  credential: TokenCredentialLike,
  options: RestClientOptions = {},
): (vaultUrl: string) => SecretClientLike {
  return (vaultUrl) => {
    const { origin, scope } = requireServiceEndpoint(vaultUrl, "key-vault");
    return {
      async getSecret(name, { version, signal }) {
        if (
          !/^[A-Za-z0-9-]{1,127}$/.test(name) ||
          (version && !/^[A-Za-z0-9]{32}$/.test(version))
        ) {
          throw new ConfigReadError("key-vault", "invalid", "not a secret name or version");
        }
        // One client per request, so its token request carries this request's signal.
        const c = new VendorClient({
          vendorLabel: "Key Vault",
          baseUrl: origin,
          auth: tokenSourceFor(credential, scope, "key-vault", signal),
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          deadlineMs: options.deadlineMs ?? 5_000,
          mapError: statusError,
        });
        const path = `/secrets/${name}${version ? `/${version}` : ""}`;
        const data = await c.request<{ value?: unknown }>(path, {
          query: { "api-version": KEY_VAULT_API_VERSION },
          signal,
        });
        return { value: typeof data?.value === "string" ? data.value : null };
      },
    };
  };
}

/**
 * Writes and removes one key-value at one label, for the
 * CLI's `set` and `unset`. The loader never writes to the store.
 *
 *   PUT    {endpoint}/kv/{key}?label=&api-version=
 *   DELETE {endpoint}/kv/{key}?label=&api-version=
 */
export function azureAppConfigWriter(
  endpoint: string,
  credential: TokenCredentialLike,
  options: RestClientOptions = {},
): AppConfigWriterLike {
  const { origin, scope } = requireServiceEndpoint(endpoint, "app-configuration");
  const client = (signal: AbortSignal) =>
    new VendorClient({
      vendorLabel: "App Configuration",
      baseUrl: origin,
      auth: tokenSourceFor(credential, scope, "app-configuration", signal),
      accept: "application/vnd.microsoft.appconfig.kv+json, application/problem+json",
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      deadlineMs: options.deadlineMs ?? 5_000,
      mapError: statusError,
    });
  const query = (label: string) => ({ label, "api-version": APP_CONFIGURATION_API_VERSION });
  return {
    async setSetting({ key, label, value, signal }) {
      await client(signal).request(`/kv/${encodeURIComponent(key)}`, {
        method: "PUT",
        query: query(label),
        body: { value },
        contentType: "application/vnd.microsoft.appconfig.kv+json",
        signal,
      });
    },
    async deleteSetting({ key, label, signal }) {
      await client(signal).request(`/kv/${encodeURIComponent(key)}`, {
        method: "DELETE",
        query: query(label),
        signal,
      });
    },
  };
}
