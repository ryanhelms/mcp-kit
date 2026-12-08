import { azureSecretClients, type SecretClientLike } from "./azureClients.js";
import type { ConfigFailureReason } from "./contract.js";
import type { TokenCredentialLike } from "./credentials.js";
import { isKeyVaultSecretUri } from "./manifest.js";
import { ConfigReadError, classifyReadError, withDeadline } from "./readError.js";

/*
 * Resolve Key Vault references. The resolved values are
 * returned on their own, never merged into the map that is validated and
 * cached, so nothing resolved can reach the Redis copy.
 */

const DEFAULT_TIMEOUT_MS = 5_000;

export interface ReferenceFailure {
  name: string;
  reason: ConfigFailureReason;
  /** A status or error code only. */
  detail?: string;
}

export interface ResolvedReferences {
  /** Secret values by setting name. Never cache or log these. */
  resolved: Record<string, string>;
  failed: ReferenceFailure[];
}

export interface ResolveReferencesOptions {
  /** Undefined (no Key Vault token): resolution is disabled, every reference "not-configured". */
  credential: TokenCredentialLike | undefined;
  signal?: AbortSignal;
  /** Total deadline for all references. Default 5 s. */
  timeoutMs?: number;
  /** A fake in tests; the REST client otherwise. */
  clientFor?: (vaultUrl: string) => SecretClientLike;
  /** Passed to the REST client when `clientFor` is not given. */
  fetchImpl?: typeof fetch;
}

function parseSecretUri(uri: string): { vaultUrl: string; name: string; version?: string } {
  const url = new URL(uri);
  const [, , name, version] = url.pathname.replace(/\/$/, "").split("/");
  return { vaultUrl: url.origin, name: name!, ...(version ? { version } : {}) };
}

/** Resolves each reference. Never throws: each failure is reported against its setting. */
export async function resolveReferences(
  references: Readonly<Record<string, string>>,
  options: ResolveReferencesOptions,
): Promise<ResolvedReferences> {
  const out: ResolvedReferences = { resolved: {}, failed: [] };
  const entries = Object.entries(references);
  if (entries.length === 0) return out;
  if (!options.credential) {
    for (const [name] of entries) {
      out.failed.push({ name, reason: "not-configured", detail: "no Key Vault credential" });
    }
    return out;
  }
  const clientFor =
    options.clientFor ??
    azureSecretClients(options.credential, {
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
  const pending = new Set(entries.map(([name]) => name));
  // Set at the deadline: an answer after it is dropped, never added late.
  let closed = false;
  try {
    await withDeadline(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, options.signal, (signal) =>
      Promise.all(
        entries.map(async ([name, uri]) => {
          try {
            if (!isKeyVaultSecretUri(uri)) {
              throw new ConfigReadError("key-vault", "invalid", "not a vault secret URI");
            }
            const { vaultUrl, name: secretName, version } = parseSecretUri(uri);
            const secret = await clientFor(vaultUrl).getSecret(secretName, {
              ...(version ? { version } : {}),
              signal,
            });
            if (typeof secret.value !== "string") {
              throw new ConfigReadError("key-vault", "not-found", "no value");
            }
            if (!closed) out.resolved[name] = secret.value;
          } catch (err) {
            if (closed) return;
            const e = classifyReadError("key-vault", err);
            out.failed.push({ name, reason: e.reason, ...(e.detail ? { detail: e.detail } : {}) });
          } finally {
            pending.delete(name);
          }
        }),
      ),
    );
  } catch (err) {
    closed = true;
    const e = classifyReadError("key-vault", err);
    for (const name of pending) {
      out.failed.push({ name, reason: e.reason });
      delete out.resolved[name];
    }
  }
  return out;
}
