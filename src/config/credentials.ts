import { McpKitError } from "../util/errors.js";
import type { BootstrapEnv } from "./contract.js";
import { audienceOfScope } from "./endpoints.js";
import {
  managedIdentityCredential,
  workloadIdentityCredential,
  type IdentityOptions,
} from "./identity.js";
import type { ConfigMode } from "./mode.js";

/*
 * One credential per audience, typed structurally.
 *
 * Deployed: the pod's workload identity, or its managed identity only when
 * CONFIG_IDENTITY=managed (src/config/identity.ts). Nothing that tries developer credentials (the
 * Azure CLI, VS Code, a token cache) exists here: no local credential may be
 * accepted in a cluster.
 *
 * Local: a static credential per audience, from the two short-lived tokens
 * dev:up mints. Each answers only its own audience's exact scopes, so the App
 * Configuration token is never sent to Key Vault, nor the reverse. Refused
 * when deployed.
 */

export interface AccessTokenLike {
  token: string;
  expiresOnTimestamp: number;
}

export interface TokenCredentialLike {
  getToken(scopes: string | string[], options?: unknown): Promise<AccessTokenLike | null>;
}

export type ConfigAudience = "app-configuration" | "key-vault";

/** The scope for a public-cloud `*.azconfig.io` store. */
export const APP_CONFIGURATION_SCOPE = "https://azconfig.io/.default";
/** The scope for a public-cloud `*.vault.azure.net` vault. */
export const KEY_VAULT_SCOPE = "https://vault.azure.net/.default";

export interface ConfigCredentials {
  appConfiguration: TokenCredentialLike | undefined;
  keyVault: TokenCredentialLike | undefined;
}

/** True when `scope` is exactly one of `audience`'s scopes, in any supported cloud. */
export function scopeMatchesAudience(scope: string, audience: ConfigAudience): boolean {
  return audienceOfScope(scope) === audience;
}

/** The `exp` claim of a JWT in milliseconds, or undefined. Never validates or logs it. */
function jwtExpiry(token: string): number | undefined {
  const payload = token.split(".")[1];
  if (!payload) return undefined;
  try {
    const exp = (
      JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown }
    ).exp;
    return typeof exp === "number" ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

class StaticTokenCredentialError extends McpKitError {
  constructor(message: string) {
    super(message);
    this.name = "StaticTokenCredentialError";
  }
}

/**
 * A credential that hands out one short-lived token for one audience. Local
 * mode only: refused when `mode` is deployed. A request for any other scope
 * is refused, naming the scope and never the token.
 */
export function staticTokenCredential(
  token: string,
  audience: ConfigAudience,
  mode: ConfigMode,
): TokenCredentialLike {
  if (mode !== "local") {
    throw new McpKitError(
      `A static ${audience} token is refused when deployed.`,
      "A cluster workload authenticates with its workload or managed identity.",
    );
  }
  const expiresOnTimestamp = jwtExpiry(token) ?? Date.now() + 5 * 60_000;
  return {
    async getToken(scopes) {
      const list = Array.isArray(scopes) ? scopes : [scopes];
      const wrong = list.find((s) => !scopeMatchesAudience(s, audience));
      if (wrong !== undefined || list.length === 0) {
        throw new StaticTokenCredentialError(
          `The ${audience} token was asked for scope ${JSON.stringify(wrong ?? "")}, which is not its audience.`,
        );
      }
      return { token, expiresOnTimestamp };
    },
  };
}

const WORKLOAD_IDENTITY_VARIABLES = [
  "AZURE_FEDERATED_TOKEN_FILE",
  "AZURE_CLIENT_ID",
  "AZURE_TENANT_ID",
] as const;

/**
 * The pod's identity. Workload identity only, unless CONFIG_IDENTITY is
 * "managed".
 *
 * Without workload identity a pod would fall to IMDS and get the NODE's
 * identity; whoever then granted that identity access "to make it work" would
 * have granted it to every pod on the node. So a missing or partial set of
 * the three variables the workload identity webhook injects refuses the
 * start, naming what is missing. IMDS is used only when CONFIG_IDENTITY is
 * exactly "managed", an explicit choice, user-assigned when AZURE_CLIENT_ID
 * is set.
 */
function deployedCredential(env: NodeJS.ProcessEnv, options: IdentityOptions): TokenCredentialLike {
  const value = (name: string) => env[name]?.trim() || undefined;
  const choice = value("CONFIG_IDENTITY");
  if (choice === "managed") {
    const clientId = value("AZURE_CLIENT_ID");
    return managedIdentityCredential(clientId ? { clientId } : {}, options);
  }
  if (choice !== undefined && choice !== "workload") {
    throw new McpKitError(
      `CONFIG_IDENTITY is "${choice}". It may be "workload" (the default) or "managed".`,
    );
  }
  const missing = WORKLOAD_IDENTITY_VARIABLES.filter((name) => value(name) === undefined);
  if (missing.length > 0) {
    throw new McpKitError(
      `Workload identity is not set up for this pod: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set.`,
      'Label the pod azure.workload.identity/use: "true" and annotate its service account with ' +
        "azure.workload.identity/client-id. The node's managed identity is not used unless " +
        "CONFIG_IDENTITY=managed is set on purpose.",
    );
  }
  return workloadIdentityCredential(
    {
      tenantId: value("AZURE_TENANT_ID")!,
      clientId: value("AZURE_CLIENT_ID")!,
      tokenFilePath: value("AZURE_FEDERATED_TOKEN_FILE")!,
    },
    options,
  );
}

/**
 * The credentials for this start. Local: one static credential per audience
 * from the bootstrap tokens, or undefined where a token is absent (no token,
 * no store read; no Key Vault token, no resolution). Deployed: the pod's
 * identity for both, and a bootstrap token present is refused. CONFIG_IDENTITY
 * is read only when deployed; in local mode it is ignored.
 */
export function configCredentials(
  bootstrap: BootstrapEnv,
  mode: ConfigMode,
  options: { env?: NodeJS.ProcessEnv } & IdentityOptions = {},
): ConfigCredentials {
  if (mode === "deployed") {
    if (
      bootstrap.appConfigAccessToken !== undefined ||
      bootstrap.keyVaultAccessToken !== undefined
    ) {
      throw new McpKitError(
        "AZURE_APPCONFIG_ACCESS_TOKEN or AZURE_KEYVAULT_ACCESS_TOKEN is set in Kubernetes.",
        "Static tokens are a local-only credential. Remove them from the chart: a pod uses its workload identity.",
      );
    }
    const { env, ...identity } = options;
    const credential = deployedCredential(env ?? process.env, identity);
    return { appConfiguration: credential, keyVault: credential };
  }
  return {
    appConfiguration:
      bootstrap.appConfigAccessToken === undefined
        ? undefined
        : staticTokenCredential(bootstrap.appConfigAccessToken, "app-configuration", mode),
    keyVault:
      bootstrap.keyVaultAccessToken === undefined
        ? undefined
        : staticTokenCredential(bootstrap.keyVaultAccessToken, "key-vault", mode),
  };
}
