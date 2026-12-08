import { readFile } from "node:fs/promises";
import http from "node:http";
import { fetchWithPolicy } from "../client/policy.js";
import { McpKitError } from "../util/errors.js";
import type { AccessTokenLike, TokenCredentialLike } from "./credentials.js";
import { CONFIG_SCOPES } from "./endpoints.js";

/*
 * The two deployed identity flows, on the kit's own HTTP policy and
 * with no Azure SDK.
 *
 * - Workload identity: the pod's federated token file is the client
 *   assertion of a client-credentials request to the Entra token endpoint.
 * - Managed identity: the instance metadata service (IMDS).
 *
 * Both hosts are constants. Neither flow follows a redirect. Tokens are held
 * in memory per scope until shortly before they expire, and are never
 * logged; an error carries a status code, never a response body.
 *
 * Public cloud only: the authority is a constant, and AZURE_AUTHORITY_HOST
 * is not read. endpoints.ts accepts only public-cloud stores and vaults.
 */

/** The Entra authority for the public cloud. */
export const AUTHORITY_HOST = "https://login.microsoftonline.com";
/** IMDS's token endpoint. A link-local address, reachable only from the instance. */
export const IMDS_TOKEN_URL = "http://169.254.169.254/metadata/identity/oauth2/token";
const IMDS_API_VERSION = "2018-02-01";
const CLIENT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const REQUEST_TIMEOUT_MS = 5_000;
/** Refresh this long before expiry, or at half the lifetime when that is shorter. */
const REFRESH_MARGIN_MS = 5 * 60_000;

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TENANT = /^[0-9a-z][0-9a-z.-]{0,253}$/i;

/** A token request was refused or answered with something unusable. Named for the classifier. */
export class IdentityError extends McpKitError {
  readonly statusCode: number | undefined;
  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = "AuthenticationError";
    this.statusCode = statusCode;
  }
}

export interface IdentityOptions {
  fetchImpl?: typeof fetch;
  /** Reads the federated token file. Injectable for tests. */
  readFileImpl?: (path: string) => Promise<string>;
  now?: () => number;
}

type Fetcher = (scope: string, signal?: AbortSignal) => Promise<AccessTokenLike>;

/** Per-scope memory cache with one request in flight per scope. */
function cached(fetchToken: Fetcher, now: () => number): TokenCredentialLike {
  const tokens = new Map<string, { token: AccessTokenLike; refreshAt: number }>();
  const inFlight = new Map<string, Promise<AccessTokenLike>>();
  return {
    async getToken(scopes, options) {
      const list = Array.isArray(scopes) ? scopes : [scopes];
      if (list.length !== 1 || !CONFIG_SCOPES.includes(list[0]!)) {
        throw new IdentityError(
          `The configuration identity was asked for scope ${JSON.stringify(list.join(" "))}, which is not a configuration audience.`,
        );
      }
      const scope = list[0]!;
      const hit = tokens.get(scope);
      if (hit && now() < hit.refreshAt) return hit.token;
      let pending = inFlight.get(scope);
      if (!pending) {
        const signal = (options as { abortSignal?: AbortSignal } | undefined)?.abortSignal;
        pending = fetchToken(scope, signal).then((token) => {
          const lifetime = token.expiresOnTimestamp - now();
          const margin = Math.min(REFRESH_MARGIN_MS, Math.max(0, lifetime / 2));
          tokens.set(scope, { token, refreshAt: token.expiresOnTimestamp - margin });
          return token;
        });
        inFlight.set(scope, pending);
        pending.then(
          () => inFlight.delete(scope),
          () => inFlight.delete(scope),
        );
      }
      return pending;
    },
  };
}

function noRedirect(fetchImpl: typeof fetch): typeof fetch {
  return (input, init) => fetchImpl(input, { ...init, redirect: "error" });
}

async function readToken(
  res: Response,
  expiry: (body: Record<string, unknown>) => number | undefined,
  now: () => number,
): Promise<AccessTokenLike> {
  if (!res.ok) {
    // The body is not read into the error: it is not needed and is not ours to log.
    await res.body?.cancel().catch(() => {});
    throw new IdentityError(`The token endpoint answered HTTP ${res.status}.`, res.status);
  }
  let body: Record<string, unknown>;
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    throw new IdentityError("The token endpoint's answer was not JSON.");
  }
  const token = body.access_token;
  const expiresOnTimestamp = expiry(body);
  if (typeof token !== "string" || token === "" || expiresOnTimestamp === undefined) {
    throw new IdentityError("The token endpoint's answer had no usable token.");
  }
  // Only a bearer token is sent as one.
  if (typeof body.token_type !== "string" || body.token_type.toLowerCase() !== "bearer") {
    throw new IdentityError("The token endpoint's answer was not a bearer token.");
  }
  // A token already expired is a failed exchange, not a result.
  if (expiresOnTimestamp <= now()) {
    throw new IdentityError("The token endpoint's answer had already expired.");
  }
  return { token, expiresOnTimestamp };
}

/**
 * A minimal GET-only fetch for IMDS over node:http, on a fresh Agent per
 * request. It never uses a proxy: not HTTP_PROXY under NODE_USE_ENV_PROXY,
 * not a global fetch dispatcher. A proxy that saw an IMDS request could
 * answer it with a token of its choosing, or see the token returned. It
 * follows no redirect and reads at most 64 KiB.
 */
export const imdsFetch: typeof fetch = (input, init) =>
  new Promise<Response>((resolve, reject) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol !== "http:") {
      reject(new IdentityError("IMDS is reached over plain http on its link-local address."));
      return;
    }
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => (headers[key] = value));
    const req = http.request(
      url,
      {
        method: init?.method ?? "GET",
        headers,
        // A fresh Agent has no proxy configuration, unlike the global agent.
        agent: new http.Agent({ keepAlive: false }),
        ...(init?.signal ? { signal: init.signal } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 65_536) req.destroy(new IdentityError("The IMDS answer is too large."));
          else chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () => {
          const status = res.statusCode ?? 500;
          const out = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (typeof value === "string") out.set(key, value);
          }
          const empty = status === 204 || status === 304;
          resolve(new Response(empty ? null : Buffer.concat(chunks), { status, headers: out }));
        });
      },
    );
    req.on("error", reject);
    req.end();
  });

function seconds(value: unknown): number | undefined {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Workload identity: `POST <authority>/<tenant>/oauth2/v2.0/token` with the
 * federated token file as `client_assertion`. The file is read on every
 * request, because the kubelet rotates it.
 */
export function workloadIdentityCredential(
  config: { tenantId: string; clientId: string; tokenFilePath: string },
  options: IdentityOptions = {},
): TokenCredentialLike {
  if (!TENANT.test(config.tenantId)) throw new McpKitError("AZURE_TENANT_ID is not a tenant id.");
  if (!GUID.test(config.clientId)) throw new McpKitError("AZURE_CLIENT_ID is not a GUID.");
  const fetchImpl = noRedirect(options.fetchImpl ?? fetch);
  const read = options.readFileImpl ?? ((p: string) => readFile(p, "utf8"));
  const now = options.now ?? Date.now;
  const url = `${AUTHORITY_HOST}/${encodeURIComponent(config.tenantId)}/oauth2/v2.0/token`;
  return cached(async (scope, signal) => {
    let assertion: string;
    try {
      assertion = (await read(config.tokenFilePath)).trim();
    } catch {
      throw new IdentityError("The federated token file could not be read.");
    }
    if (!assertion) throw new IdentityError("The federated token file is empty.");
    const res = await fetchWithPolicy(
      {
        url,
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: config.clientId,
          scope,
          client_assertion_type: CLIENT_ASSERTION_TYPE,
          client_assertion: assertion,
        }).toString(),
        ...(signal ? { signal } : {}),
      },
      { fetchImpl, timeoutMs: REQUEST_TIMEOUT_MS, maxRetries: 1, vendorLabel: "Entra ID" },
    );
    return readToken(
      res,
      (b) => {
        const s = seconds(b.expires_in);
        return s === undefined ? undefined : now() + s * 1000;
      },
      now,
    );
  }, now);
}

/** Managed identity over IMDS, for the given user-assigned client id or the system identity. */
export function managedIdentityCredential(
  config: { clientId?: string },
  options: IdentityOptions = {},
): TokenCredentialLike {
  if (config.clientId !== undefined && !GUID.test(config.clientId)) {
    throw new McpKitError("AZURE_CLIENT_ID is not a GUID.");
  }
  const fetchImpl = noRedirect(options.fetchImpl ?? imdsFetch);
  const now = options.now ?? Date.now;
  return cached(async (scope, signal) => {
    const url = new URL(IMDS_TOKEN_URL);
    url.searchParams.set("api-version", IMDS_API_VERSION);
    url.searchParams.set("resource", scope.slice(0, -"/.default".length));
    if (config.clientId) url.searchParams.set("client_id", config.clientId);
    const res = await fetchWithPolicy(
      { url: url.href, headers: { Metadata: "true" }, ...(signal ? { signal } : {}) },
      { fetchImpl, timeoutMs: REQUEST_TIMEOUT_MS, maxRetries: 1, vendorLabel: "IMDS" },
    );
    return readToken(
      res,
      (b) => {
        const s = seconds(b.expires_on);
        return s === undefined ? undefined : s * 1000;
      },
      now,
    );
  }, now);
}
