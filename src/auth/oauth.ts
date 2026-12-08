import { McpKitError } from "../util/errors.js";

/**
 * A token endpoint's grant. `expires_in` is optional because some vendors
 * (Notion) issue access tokens with no expiry; see `grantExpiresAt`.
 */
export interface OAuthGrantResponse {
  access_token: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
}

/**
 * The grant as the form-encoded call has always typed it. Kept so existing
 * servers compile unchanged; a call that passes `options` gets
 * `OAuthGrantResponse`, which does not promise an expiry.
 */
export interface OAuthTokenResponse extends OAuthGrantResponse {
  expires_in: number;
}

export interface OAuthTokenRequestOptions {
  /**
   * How the grant parameters travel. `"form"` (the default) is RFC 6749's
   * `application/x-www-form-urlencoded`; `"json"` sends a JSON object, which
   * Notion's and Atlassian's token endpoints require.
   */
  body?: "form" | "json";
  /**
   * How a confidential client (one with a secret) authenticates.
   * `"basic"` (the default) sends the secret in an HTTP Basic header, RFC
   * 6749's preferred method. `"body"` sends `client_id` and `client_secret`
   * as body fields beside the grant parameters, as Atlassian's 3LO token
   * endpoint documents (with `body: "json"`); no header then carries the
   * secret. A public client (no secret) sends `client_id` in the body either way.
   */
  clientAuth?: "basic" | "body";
  /**
   * Cancels the request: pass the signal TokenStore hands `refreshGrant` under
   * its lock. It cancels only until the vendor answers. Once a response has
   * arrived the vendor has acted (a rotating vendor has already spent the old
   * refresh token), so the body is read to the end and the grant returned.
   */
  signal?: AbortSignal;
}

/**
 * POST to an OAuth2 token endpoint. Public (PKCE) clients pass client_id in
 * the body; confidential clients authenticate with HTTP Basic, or with the
 * secret in the body when `options.clientAuth` is `"body"`.
 * The endpoint URL and grant parameters stay vendor-side.
 */
export function requestOAuthToken(
  tokenUrl: string,
  params: Record<string, string>,
  clientId: string,
  clientSecret: string | undefined,
  fetchImpl?: typeof fetch,
  vendorLabel?: string,
): Promise<OAuthTokenResponse>;
export function requestOAuthToken(
  tokenUrl: string,
  params: Record<string, string>,
  clientId: string,
  clientSecret: string | undefined,
  fetchImpl: typeof fetch | undefined,
  vendorLabel: string | undefined,
  options: OAuthTokenRequestOptions,
): Promise<OAuthGrantResponse>;
export async function requestOAuthToken(
  tokenUrl: string,
  params: Record<string, string>,
  clientId: string,
  clientSecret: string | undefined,
  fetchImpl: typeof fetch = fetch,
  vendorLabel = "The vendor",
  options: OAuthTokenRequestOptions = {},
): Promise<OAuthGrantResponse> {
  const json = options.body === "json";
  const fields: Record<string, string> = { ...params };
  const headers: Record<string, string> = {
    "Content-Type": json ? "application/json" : "application/x-www-form-urlencoded",
    Accept: "application/json",
  };
  if (clientSecret && options.clientAuth !== "body") {
    headers.Authorization =
      "Basic " + Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  } else {
    fields.client_id = clientId;
    if (clientSecret) fields.client_secret = clientSecret;
  }
  const body = json ? JSON.stringify(fields) : new URLSearchParams(fields);

  // The caller's signal cancels the request until the vendor answers, and no
  // longer: an abort while the body is read would throw away a grant the
  // vendor has already issued.
  let detach = () => undefined as void;
  let signal: AbortSignal | undefined;
  if (options.signal) {
    const outer = options.signal;
    const inner = new AbortController();
    if (outer.aborted) inner.abort(outer.reason);
    const forward = () => inner.abort(outer.reason);
    outer.addEventListener("abort", forward, { once: true });
    detach = () => outer.removeEventListener("abort", forward);
    signal = inner.signal;
  }
  let res: Response;
  try {
    res = await fetchImpl(tokenUrl, {
      method: "POST",
      headers,
      body,
      ...(signal ? { signal } : {}),
    });
  } finally {
    detach();
  }
  if (!res.ok) {
    // Never echo the response body verbatim — it can reflect request params.
    let detail = `HTTP ${res.status}`;
    try {
      const err = (await res.json()) as { error?: string; error_description?: string };
      if (err.error)
        detail = `${err.error}${err.error_description ? `: ${err.error_description}` : ""}`;
    } catch {
      // non-JSON error body; keep the status line
    }
    // A vendor that reflects the request in its description must not carry
    // the secret into an error message or a log line.
    if (clientSecret) detail = detail.split(clientSecret).join("[redacted]");
    throw new McpKitError(`${vendorLabel} token endpoint rejected the request (${detail}).`);
  }
  return (await res.json()) as OAuthGrantResponse;
}
