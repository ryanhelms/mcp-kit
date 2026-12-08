import type { StoredTokens } from "./tokenStore.js";
import { AuthRequiredError } from "../util/errors.js";

/** What a whoami tool can report about the current credential. */
export interface TokenInfo {
  /** Epoch ms, or null when the caller supplied a token we did not mint. */
  expiresAt: number | null;
  /** Space-separated scopes, or null when unknown. */
  scope: string | null;
  /** How the credential reached us — shown to the model for diagnosis. */
  origin: "machine-store" | "request";
}

/**
 * The credential a tool call runs under. Splitting this out is what lets one
 * process serve two very different deployments:
 *
 * - **stdio / local HTTP** — one operator, one machine-bound token on disk.
 * - **hosted HTTP** — many business users, each request carrying its own
 *   bearer token, so the vendor's own per-user permissions apply. Sharing a single
 *   stored token there would make every caller act as whoever ran the login,
 *   silently bypassing project and folder permissions.
 */
export interface TokenSource {
  getAccessToken(): Promise<string>;
  describe(): TokenInfo;
}

/** A TokenSource that can also persist a fresh grant (interactive sign-in). */
export interface PersistentTokenSource extends TokenSource {
  load(): StoredTokens | null;
  save(tokens: StoredTokens): void;
}

export function isPersistent(source: TokenSource): source is PersistentTokenSource {
  return (
    typeof (source as PersistentTokenSource).save === "function" &&
    typeof (source as PersistentTokenSource).load === "function"
  );
}

/**
 * A token handed to us on the request, e.g. the `Authorization: Bearer …` a
 * Copilot Studio connector attaches after the user completes OAuth against
 * the vendor. We cannot refresh it — the client owns that lifecycle — so an
 * expired token surfaces as a normal 401 from the vendor.
 */
export class RequestTokenSource implements TokenSource {
  readonly #token: string;

  constructor(token: string) {
    if (!token || /\s/.test(token)) throw new AuthRequiredError("A request token is required.");
    this.#token = token;
    Object.freeze(this);
  }

  getAccessToken(): Promise<string> {
    return Promise.resolve(this.#token);
  }

  describe(): TokenInfo {
    return { expiresAt: null, scope: null, origin: "request" };
  }

  toJSON(): TokenInfo {
    return this.describe();
  }
}

export interface FixedTokenSourceOptions {
  /** The variable the token came from, named in the refusal (never the value). */
  envVar?: string;
}

/**
 * One integration token the operator configured, for a server run
 * without a sign-in (a vendor's personal access token
 * or an internal connection token). Nothing to refresh, nothing to store.
 *
 * Use it only as the `operator` source (stdio and local HTTP). In bearer mode
 * each request carries its own token, and a fixed token there would make
 * every caller act as the operator; `tokenSourceForRequest` never hands the
 * operator to a bearer request, so the kit keeps that boundary.
 *
 * The token lives in a private field: it is not an own property, so
 * `JSON.stringify`, `Object.keys` and string conversion never show it.
 * `describe()` reports it as the machine's own credential, the same shape
 * a hand-written fixed source would return.
 */
export class FixedTokenSource implements TokenSource {
  readonly #token: string;

  constructor(token: string, opts: FixedTokenSourceOptions = {}) {
    // Whitespace (a pasted newline) would end up in the Authorization header.
    if (!token || /\s/.test(token)) {
      throw new AuthRequiredError(
        `The integration token${opts.envVar ? ` in ${opts.envVar}` : ""} is empty or contains whitespace.`,
      );
    }
    this.#token = token;
    Object.freeze(this);
  }

  getAccessToken(): Promise<string> {
    return Promise.resolve(this.#token);
  }

  describe(): TokenInfo {
    return { expiresAt: null, scope: null, origin: "machine-store" };
  }

  toJSON(): TokenInfo {
    return this.describe();
  }

  toString(): string {
    return "[FixedTokenSource]";
  }
}

/** Mode is server configuration, never inferred from the absence of a token.
 * Open discovery requests receive a source that refuses credential acquisition.
 * Even if tools/call were misconfigured as open, it cannot use an operator grant. */
export function tokenSourceForRequest(
  mode: "local" | "bearer",
  bearerToken: string | undefined,
  operator?: TokenSource,
): TokenSource {
  if (mode === "bearer") {
    if (bearerToken !== undefined) return new RequestTokenSource(bearerToken);
    return Object.freeze({
      getAccessToken: async (): Promise<string> => {
        throw new AuthRequiredError("This request has no delegated credential.");
      },
      describe: (): TokenInfo => ({ expiresAt: null, scope: null, origin: "request" }),
    });
  }
  if (mode !== "local" || !operator)
    throw new AuthRequiredError("No operator credential source is configured.");
  return operator;
}
