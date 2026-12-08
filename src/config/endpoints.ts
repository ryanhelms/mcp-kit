import type { ConfigAudience } from "./credentials.js";
import { ConfigReadError } from "./readError.js";

/*
 * Which hosts may receive a configuration token. Checked before any
 * token is read, so a misconfigured endpoint or a tampered reference can
 * never carry a token anywhere else.
 *
 * Each accepted form is exactly `https://<name>.<suffix>`: https, one name
 * label, no userinfo, no port, no path, no query, no fragment.
 */

/**
 * Each audience's host suffix, mapped to the token scope it needs. Public
 * cloud only: the deployed identity's authority is a constant
 * (login.microsoftonline.com), so a sovereign-cloud store or vault could
 * never get a token, and is refused here rather than failing later.
 */
const SUFFIX_SCOPES: Record<ConfigAudience, Readonly<Record<string, string>>> = {
  "app-configuration": { "azconfig.io": "https://azconfig.io/.default" },
  "key-vault": { "vault.azure.net": "https://vault.azure.net/.default" },
};

const NAME_LABEL: Record<ConfigAudience, RegExp> = {
  // App Configuration store names: 5-50 letters, digits and hyphens.
  "app-configuration": /^[a-z0-9][a-z0-9-]{3,48}[a-z0-9]$/,
  // Key Vault names: 3-24 letters, digits and hyphens.
  "key-vault": /^[a-z0-9][a-z0-9-]{1,22}[a-z0-9]$/,
};

export interface ServiceEndpoint {
  /** `https://<name>.<suffix>`, lower case, no trailing slash. */
  origin: string;
  /** The token scope for this endpoint's cloud. */
  scope: string;
}

/**
 * Checks an App Configuration endpoint or a Key Vault URL and returns its
 * origin and scope, or undefined when it is not one of the accepted forms.
 * `allowPath` lets a Key Vault secret URI through to its origin.
 */
export function serviceEndpoint(
  value: string,
  audience: ConfigAudience,
  options: { allowPath?: boolean } = {},
): ServiceEndpoint | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return undefined;
  if (url.search || url.hash) return undefined;
  if (!options.allowPath && url.pathname !== "/") return undefined;
  // The raw string, not just the parsed URL: "https://x.azconfig.io:443"
  // normalises its port away, and a default port is still not the plain form.
  const authority = value.slice("https://".length).split("/")[0]!.toLowerCase();
  if (authority !== url.hostname) return undefined;
  const host = url.hostname;
  const dot = host.indexOf(".");
  if (dot < 0) return undefined;
  const name = host.slice(0, dot);
  const suffix = host.slice(dot + 1);
  const scope = SUFFIX_SCOPES[audience][suffix];
  if (scope === undefined || !NAME_LABEL[audience].test(name)) return undefined;
  return { origin: `https://${host}`, scope };
}

/** As serviceEndpoint, but throws ConfigReadError `invalid` naming only the audience. */
export function requireServiceEndpoint(
  value: string,
  audience: ConfigAudience,
  options: { allowPath?: boolean } = {},
): ServiceEndpoint {
  const endpoint = serviceEndpoint(value, audience, options);
  if (!endpoint) {
    throw new ConfigReadError(
      audience === "app-configuration" ? "app-configuration" : "key-vault",
      "invalid",
      audience === "app-configuration"
        ? "endpoint is not https://<store>.azconfig.io"
        : "vault URL is not https://<vault>.vault.azure.net",
    );
  }
  return endpoint;
}

/** Every scope a deployed identity may be asked for. */
export const CONFIG_SCOPES: readonly string[] = [
  ...Object.values(SUFFIX_SCOPES["app-configuration"]),
  ...Object.values(SUFFIX_SCOPES["key-vault"]),
];

/** The audience a scope belongs to, or undefined. */
export function audienceOfScope(scope: string): ConfigAudience | undefined {
  for (const audience of ["app-configuration", "key-vault"] as const) {
    if (Object.values(SUFFIX_SCOPES[audience]).includes(scope)) return audience;
  }
  return undefined;
}
