import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { McpKitError } from "../util/errors.js";
import { log } from "../util/logger.js";
import { requestOAuthToken, type OAuthGrantResponse } from "./oauth.js";
import { grantExpiresAt, type StoredTokens } from "./tokenStore.js";

/*
 * The loopback authorization-code flow every server wrote by hand.
 * PKCE and scope are options. What stays vendor-side: the authorize and token URLs, the extra
 * authorize parameters, and how a token response becomes the stored envelope.
 */

/** Loopback only: the callback never listens on a reachable interface. */
export const LOOPBACK_HOST = "127.0.0.1";
/**
 * The IPv6 loopback, listened on as well where the host has it. The redirect
 * URI says `localhost`, which a browser may resolve to `::1`; if this server
 * did not hold `[::1]:<port>`, another local process could, and would receive
 * the code.
 */
export const LOOPBACK_HOST_V6 = "::1";

/** The callback port (on 127.0.0.1 or ::1) is held by another process: often a sign-in already in progress. */
export class CallbackPortInUseError extends McpKitError {
  readonly port: number;
  constructor(message: string, port: number, hint?: string) {
    super(message, hint);
    this.name = "CallbackPortInUseError";
    this.port = port;
  }
}
/** How long a sign-in may wait for the browser. */
export const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

/** Opens a URL in the person's browser, detached. */
export function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "win32"
      ? ["cmd", ["/c", "start", "", url.replace(/&/g, "^&")]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  spawn(cmd as string, args as string[], { detached: true, stdio: "ignore" }).unref();
}

export interface CallbackServer {
  /** The port actually bound (differs from the request only when it was 0). */
  port: number;
  /** The 127.0.0.1 listener. */
  server: Server;
  /** Every listener: 127.0.0.1, and ::1 where the host has it. */
  servers: Server[];
  /** Settles with the code from the first valid callback, or rejects. */
  code: Promise<string>;
  close(): void;
  /**
   * The provider error from a callback that carried no `state`,
   * recorded only with `reportUnverifiedErrors`. Undefined otherwise. It never
   * ends the flow by itself (see startCallbackServer). Optional, so a
   * server's own fake of this interface need not implement it.
   */
  unverifiedError?: () => string | undefined;
  /**
   * True when `ipv6InUse: "ipv4-only"` left [::1] to another
   * process, so only 127.0.0.1 listens and the redirect URI must name it.
   * Optional, as above; absent means false.
   */
  ipv4Only?: boolean;
}

export interface CallbackServerOptions {
  port: number;
  expectedState: string;
  timeoutMs?: number;
  /** "Notion", "Autodesk": names the vendor in messages. Default "the vendor". */
  vendorLabel?: string;
  /** What the person should do after a failure, e.g. "Call notion_login again." */
  retryHint?: string;
  /** The callback path. Default `/callback`. */
  path?: string;
  /**
   * On a callback with an `error` and no `state`, tell the browser
   * what the provider said and record it (`unverifiedError()`), rather than
   * the generic "does not belong to this sign-in" page. The flow is not
   * ended either way. Default false.
   */
  reportUnverifiedErrors?: boolean;
  /**
   * What to do when another process holds [::1]:<port>.
   * `"refuse"` (default) throws CallbackPortInUseError.
   * `"ipv4-only"` listens on 127.0.0.1 alone, logs a note and sets
   * `ipv4Only`; the redirect URI must then name 127.0.0.1, which
   * startOAuthLogin does. Use it only for a vendor that accepts
   * `http://127.0.0.1:<port><path>` as a redirect URI.
   */
  ipv6InUse?: "refuse" | "ipv4-only";
}

/** OAuth error codes are a fixed vocabulary: keep word characters, dots and dashes. */
const oauthErrorCode = (error: string) => error.replace(/[^\w.-]/g, "");

function escapeHtml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string,
  );
}

/**
 * Listens on 127.0.0.1, and on ::1 where the host has it, for one
 * authorization callback. A request whose `state` is wrong is answered with
 * an error page and otherwise ignored: it is not the browser this flow
 * opened, and it must not be able to end the flow. The first request with
 * the right state ends it (with its code, or with its `error`), and the
 * listeners close; so does the timeout.
 *
 * The kit decides the `error`-without-`state` callback: it never ends the
 * flow. RFC 6749 (4.1.2.1) has the provider return `state` with an error, so
 * a missing one proves nothing about who sent it. The listener is on
 * loopback, but any web page the person has open can make the browser
 * request `http://localhost:<port>/callback?error=access_denied` (an <img>
 * or a navigation), and any local process can send it directly. If that
 * ended the flow, anyone could cancel the person's sign-in, over and over.
 * So it stays a request that is answered and otherwise ignored. With
 * `reportUnverifiedErrors` the answer names the provider's error (the
 * person, who is the one in the browser, learns sign-in failed) and the
 * error is recorded. The login tool reports it as `providerError` on
 * `waiting_for_browser` and does nothing else: a progress check is made by
 * the model unprompted, so it must not end the flow either. Only an explicit
 * `cancel: true` (createLoginTool's `allowCancel`) ends it, and never while a
 * valid code is being exchanged. A success callback still needs the right
 * `state`, always.
 */
export async function startCallbackServer(opts: CallbackServerOptions): Promise<CallbackServer> {
  const vendor = opts.vendorLabel ?? "the vendor";
  const retry = opts.retryHint ?? "Start sign-in again.";
  const path = opts.path ?? "/callback";
  let resolveCode!: (code: string) => void;
  let rejectCode!: (err: Error) => void;
  const code = new Promise<string>((res, rej) => {
    resolveCode = res;
    rejectCode = rej;
  });
  // A caller that only awaits the code later must not see an unhandled rejection.
  code.catch(() => undefined);

  const timeout: { timer?: NodeJS.Timeout } = {};
  let unverified: string | undefined;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://localhost`);
    if (url.pathname !== path) {
      res.writeHead(404).end();
      return;
    }
    const finish = (status: number, message: string) => {
      res
        .writeHead(status, { "Content-Type": "text/html; charset=utf-8", Connection: "close" })
        .end(
          `<html><body style="font-family:sans-serif"><h2>${escapeHtml(message)}</h2>` +
            `<p>You can close this window and return to Claude.</p></body></html>`,
        );
      close();
    };
    const stateless = !url.searchParams.has("state");
    const statelessError = url.searchParams.get("error");
    if (opts.reportUnverifiedErrors && stateless && statelessError) {
      // Not proof of anything (see above): answer the browser, record it, keep waiting.
      unverified = oauthErrorCode(statelessError).slice(0, 64);
      res
        .writeHead(400, { "Content-Type": "text/html; charset=utf-8", Connection: "close" })
        .end(
          `<html><body style="font-family:sans-serif"><h2>Sign-in did not complete</h2>` +
            `<p>${escapeHtml(`${vendor} did not complete the sign-in (${unverified}).`)} ` +
            `${escapeHtml(retry)}</p></body></html>`,
        );
      return;
    }
    if (url.searchParams.get("state") !== opts.expectedState) {
      // Not this flow's browser: answer it, keep waiting for the real one.
      res
        .writeHead(400, { "Content-Type": "text/html; charset=utf-8", Connection: "close" })
        .end(
          `<html><body style="font-family:sans-serif"><h2>Invalid sign-in response</h2>` +
            `<p>This response does not belong to the sign-in in progress.</p></body></html>`,
        );
      return;
    }
    const error = url.searchParams.get("error");
    if (error) {
      finish(400, "Sign-in failed");
      // OAuth error codes are a fixed vocabulary; keep only word characters.
      rejectCode(
        new McpKitError(`${vendor} sign-in returned an error: ${oauthErrorCode(error)}`, retry),
      );
      return;
    }
    const got = url.searchParams.get("code");
    if (!got) {
      finish(400, "Invalid sign-in response");
      rejectCode(new McpKitError("The sign-in callback carried no authorization code.", retry));
      return;
    }
    finish(200, `Signed in to ${vendor}`);
    resolveCode(got);
  });

  const servers: Server[] = [server];
  const close = () => {
    if (timeout.timer) clearTimeout(timeout.timer);
    for (const s of servers) {
      if (s.listening) {
        s.close();
        s.closeAllConnections();
      }
    }
  };
  const inUseHint =
    "Another sign-in may be in progress: finish it in the browser, or wait for it to time out. " +
    "Otherwise another process holds the callback port; stop it, or change the callback port " +
    `and add http://localhost:<port>${path} to the ${vendor} app's redirect URIs.`;
  const listenOn = (s: Server, port: number, host: string) =>
    new Promise<void>((res, rej) => {
      s.once("error", rej);
      s.listen(port, host, () => {
        s.off("error", rej);
        res();
      });
    });

  try {
    await listenOn(server, opts.port, LOOPBACK_HOST);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    throw e.code === "EADDRINUSE"
      ? new CallbackPortInUseError(
          `Could not listen on ${LOOPBACK_HOST}:${opts.port}: the port is in use.`,
          opts.port,
          inUseHint,
        )
      : new McpKitError(`Could not listen on ${LOOPBACK_HOST}:${opts.port} (${e.message}).`);
  }
  const port = (server.address() as AddressInfo).port;
  let ipv4Only = false;
  const v6 = createServer(server.listeners("request")[0] as Parameters<typeof createServer>[0]);
  try {
    await listenOn(v6, port, LOOPBACK_HOST_V6);
    servers.push(v6);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    // No IPv6 loopback on this host: nothing can listen there, so nothing to guard.
    if (e.code === "EADDRINUSE" && opts.ipv6InUse === "ipv4-only") {
      // The redirect URI will name 127.0.0.1, which this process holds, so
      // the browser never goes to whoever holds [::1]:<port>.
      ipv4Only = true;
      log.warn(
        "sign-in callback listens on 127.0.0.1 only: [::1] port is held by another process",
        {
          port,
        },
      );
    } else if (e.code !== "EADDRNOTAVAIL" && e.code !== "EAFNOSUPPORT") {
      close();
      throw e.code === "EADDRINUSE"
        ? new CallbackPortInUseError(
            `Could not listen on [${LOOPBACK_HOST_V6}]:${port}: another process holds it, and ` +
              "the browser may send the code there.",
            port,
            inUseHint,
          )
        : new McpKitError(`Could not listen on [${LOOPBACK_HOST_V6}]:${port} (${e.message}).`);
    }
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
  const timer = setTimeout(() => {
    close();
    rejectCode(
      new McpKitError(
        `Timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${vendor} sign-in.`,
        retry,
      ),
    );
  }, timeoutMs);
  timer.unref();
  timeout.timer = timer;

  return { port, server, servers, code, close, unverifiedError: () => unverified, ipv4Only };
}

export interface PkcePair {
  verifier: string;
  challenge: string;
}

/** An RFC 7636 S256 verifier and challenge. */
export function pkcePair(): PkcePair {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** A token response as it arrives: the OAuth fields plus whatever the vendor adds. */
export type OAuthGrant = OAuthGrantResponse & Record<string, unknown>;

export interface OAuthLoginOptions<T = StoredTokens> {
  /** "Notion", "Autodesk", "Procore": names the vendor in messages. */
  vendorLabel: string;
  authorizeUrl: string;
  tokenUrl: string;
  clientId: string;
  /** Present: a confidential client (HTTP Basic). Absent: a public client. */
  clientSecret?: string;
  /** Refuse to start without a client secret, as well as without a client id. */
  requireClientSecret?: boolean;
  /** Message and hint when the credentials are missing; name the env vars. */
  missingCredentials?: { message: string; hint?: string };
  /** The loopback port registered as a redirect URI; 0 binds any (tests). */
  callbackPort: number;
  /** Host written into the redirect URI. Default `localhost`. */
  redirectHost?: string;
  /** Callback path. Default `/callback`. */
  callbackPath?: string;
  /** Space-separated scopes, sent as `scope` and stored on the envelope. */
  scope?: string;
  /**
   * Send an S256 PKCE challenge and the verifier at the exchange. Default
   * true: the code is useless to whoever intercepts it without the verifier.
   * Pass false only for a vendor that refuses the parameters.
   */
  pkce?: boolean;
  /** Extra authorize parameters, e.g. Notion's `owner: "user"`, Autodesk's `prompt`. */
  authorizeParams?: Record<string, string>;
  /** How the code exchange travels. Default "form"; Notion needs "json". */
  tokenBody?: "form" | "json";
  /**
   * How the client authenticates at the code exchange: `"basic"` (default) or
   * `"body"` (client_secret beside the grant, as Atlassian documents). See
   * `OAuthTokenRequestOptions.clientAuth`.
   */
  clientAuth?: "basic" | "body";
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Called once the callback server listens, with the URL to open. Default: the browser. */
  openUrl?: (url: string) => void;
  /** Hint after a failed or timed-out callback, e.g. "Call notion_login again." */
  retryHint?: string;
  /** See CallbackServerOptions.reportUnverifiedErrors. Default false. */
  reportUnverifiedErrors?: boolean;
  /**
   * See CallbackServerOptions.ipv6InUse. With `"ipv4-only"`, when
   * [::1] is held the redirect URI names `127.0.0.1` in place of
   * `redirectHost`. Register `http://127.0.0.1:<port><path>` with the vendor.
   */
  ipv6InUse?: "refuse" | "ipv4-only";
  /**
   * Turns the token response into what the store keeps. Default
   * {@link grantToStoredTokens}, which keeps the five kit fields.
   */
  toTokens?: (grant: OAuthGrant, now: number) => T;
}

export interface StartedOAuthLogin<T = StoredTokens> {
  authorizeUrl: string;
  redirectUri: string;
  /** Settles with the stored envelope once the browser returns and the code is exchanged. */
  tokens: Promise<T>;
  /** Stops waiting: closes the callback listener. */
  cancel(): void;
  /** The callback server's unverifiedError, when the flow has one. */
  unverifiedError?: () => string | undefined;
  /**
   * True from the moment a valid code arrives until the exchange
   * settles. A cancel then would drop a grant the vendor may already have
   * issued, so the login tool never cancels while this is true.
   */
  exchanging?: () => boolean;
}

/**
 * A token response as the kit's five-field envelope. Refuses a response with
 * no access token or an unusable lifetime; a missing `expires_in` is stored as
 * non-expiring (NON_EXPIRING_AT), the same as the store's own refresh.
 */
export function grantToStoredTokens(
  grant: OAuthGrant,
  vendorLabel: string,
  scope: string,
  now: number = Date.now(),
): StoredTokens {
  if (typeof grant.access_token !== "string" || grant.access_token.length === 0) {
    throw new McpKitError(`${vendorLabel}'s token endpoint returned no access token.`);
  }
  let expiresAt: number;
  try {
    expiresAt = grantExpiresAt(grant.expires_in, now);
  } catch {
    throw new McpKitError(`${vendorLabel}'s token endpoint returned an unusable token lifetime.`);
  }
  return {
    accessToken: grant.access_token,
    refreshToken: typeof grant.refresh_token === "string" ? grant.refresh_token : "",
    expiresAt,
    scope: typeof grant.scope === "string" ? grant.scope : scope,
    obtainedAt: now,
  };
}

/**
 * Starts the authorization-code flow: loopback listener up, browser opened,
 * then (in the background) the code exchanged at the token endpoint. Returns
 * at once with the authorize URL, so a login TOOL never holds a call open for
 * the minutes a person takes in the browser.
 *
 * Nothing it returns, throws or logs carries a token or the client secret.
 */
export async function startOAuthLogin<T = StoredTokens>(
  opts: OAuthLoginOptions<T>,
): Promise<StartedOAuthLogin<T>> {
  if (!opts.clientId || (opts.requireClientSecret && !opts.clientSecret)) {
    throw new McpKitError(
      opts.missingCredentials?.message ??
        `The ${opts.vendorLabel} OAuth client is not configured, so sign-in cannot start.`,
      opts.missingCredentials?.hint,
    );
  }
  const state = randomBytes(16).toString("base64url");
  const path = opts.callbackPath ?? "/callback";
  const callback = await startCallbackServer({
    port: opts.callbackPort,
    expectedState: state,
    vendorLabel: opts.vendorLabel,
    path,
    ...(opts.retryHint !== undefined ? { retryHint: opts.retryHint } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.reportUnverifiedErrors ? { reportUnverifiedErrors: true } : {}),
    ...(opts.ipv6InUse ? { ipv6InUse: opts.ipv6InUse } : {}),
  });
  const host = callback.ipv4Only === true ? LOOPBACK_HOST : (opts.redirectHost ?? "localhost");
  const redirectUri = `http://${host}:${callback.port}${path}`;
  const pkce = (opts.pkce ?? true) ? pkcePair() : undefined;
  const url = new URL(opts.authorizeUrl);
  url.search = new URLSearchParams({
    ...opts.authorizeParams,
    response_type: "code",
    client_id: opts.clientId,
    redirect_uri: redirectUri,
    state,
    ...(opts.scope ? { scope: opts.scope } : {}),
    ...(pkce ? { code_challenge: pkce.challenge, code_challenge_method: "S256" } : {}),
  }).toString();

  const scope = opts.scope ?? "";
  const toTokens =
    opts.toTokens ??
    ((grant: OAuthGrant, now: number) =>
      grantToStoredTokens(grant, opts.vendorLabel, scope, now) as T);

  let exchanging = false;
  const tokens = callback.code.then(async (code) => {
    exchanging = true;
    try {
      return await exchange(code);
    } finally {
      exchanging = false;
    }
  });
  async function exchange(code: string): Promise<T> {
    const grant = (await requestOAuthToken(
      opts.tokenUrl,
      {
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        ...(pkce ? { code_verifier: pkce.verifier } : {}),
      },
      opts.clientId,
      opts.clientSecret || undefined,
      opts.fetchImpl ?? fetch,
      opts.vendorLabel,
      {
        body: opts.tokenBody ?? "form",
        ...(opts.clientAuth ? { clientAuth: opts.clientAuth } : {}),
      },
    )) as OAuthGrant;
    return toTokens(grant, Date.now());
  }
  tokens.catch(() => undefined);

  (opts.openUrl ?? openBrowser)(url.href);
  return {
    authorizeUrl: url.href,
    redirectUri,
    tokens,
    cancel: () => callback.close(),
    ...(callback.unverifiedError ? { unverifiedError: callback.unverifiedError } : {}),
    exchanging: () => exchanging,
  };
}
