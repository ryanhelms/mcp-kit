/**
 * Base error for anything a server intentionally surfaces to the MCP client.
 * The message must be clean and actionable — never a stack trace, never a raw
 * vendor payload, never a token.
 *
 * Vendors subclass or alias it.
 */
export class McpKitError extends Error {
  readonly hint: string | undefined;

  constructor(message: string, hint?: string) {
    super(message);
    this.name = "McpKitError";
    this.hint = hint;
  }

  /** Single-string form shown to the model. */
  toDisplay(): string {
    return this.hint ? `${this.message}\nHint: ${this.hint}` : this.message;
  }
}

/**
 * Thrown when a credential is missing or refresh failed. The login hint is
 * vendor-specific ("Run `npm run login` …"), so the vendor supplies it —
 * usually once, via a small subclass or a bound factory.
 */
export class AuthRequiredError extends McpKitError {
  constructor(detail: string, loginHint?: string) {
    super(`Not authenticated: ${detail}`, loginHint);
    this.name = "AuthRequiredError";
  }
}

/**
 * A token refresh was sent and its answer has not come yet. It may
 * still arrive (the store keeps waiting for it under the lock), so this is
 * not an auth failure and must not prompt a new sign-in: retry shortly.
 * Deliberately not an AuthRequiredError, and its message never says "not
 * authenticated", so clients that offer Connect on those do not.
 */
export class TokenRefreshPendingError extends McpKitError {
  /** Always true: the same call is expected to succeed shortly. */
  readonly retryable = true;
  /** A suggested wait before retrying. */
  readonly retryAfterMs: number;

  constructor(detail: string, retryAfterMs = 5_000) {
    super(
      `Token refresh pending: ${detail}`,
      "Try again in a few seconds. Signing in again is not needed.",
    );
    this.name = "TokenRefreshPendingError";
    this.retryAfterMs = retryAfterMs;
  }
}
