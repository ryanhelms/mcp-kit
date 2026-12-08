import {
  ConnectorErrorSchema,
  type ConnectorError,
  type ConnectionExecutionContext,
} from "../contracts/index.js";
import { AuthRequiredError, McpKitError, TokenRefreshPendingError } from "../util/errors.js";
import { abortable } from "../util/cancellation.js";
import { fetchWithPolicy, KitHttpError, type PolicyOptions, type PolicyRequest } from "./policy.js";
import { retryAfterMs } from "./rate-limit.js";

/** Safe transportable failure: no vendor body, request URL or raw cause. */
export class ConnectorFailure extends McpKitError {
  readonly #failure: ConnectorError;
  constructor(failure: ConnectorError) {
    const parsed = ConnectorErrorSchema.parse(failure);
    super(`Connector request failed: ${parsed.code}.`);
    this.name = "ConnectorFailure";
    this.#failure = parsed;
  }
  toJSON(): ConnectorError {
    return { ...this.#failure };
  }
}

export type VendorFailureMapper = (failure: {
  status: number;
  headers: Headers;
}) => ConnectorError | undefined;

export function responseFailure(response: Response, map?: VendorFailureMapper): ConnectorError {
  const mapped = map?.({ status: response.status, headers: new Headers(response.headers) });
  if (mapped) return ConnectorErrorSchema.parse(mapped);
  if (response.status === 401) return { code: "reconnect-required" };
  // A 403 never invalidates an entire account without an explicit vendor mapping.
  if (response.status === 403) return { code: "forbidden" };
  if (response.status === 404) return { code: "not-found" };
  if (response.status === 429) {
    const retry = retryAfterMs(response.headers.get("retry-after"));
    return {
      code: "rate-limited",
      ...(retry === undefined
        ? {}
        : { retryAfterMs: Math.min(86_400_000, Math.max(0, Math.ceil(retry))) }),
    };
  }
  if (response.status >= 500 || response.status === 408) return { code: "unavailable" };
  return { code: "invalid-request" };
}

export interface ConnectionRequestOptions extends PolicyOptions {
  /** Whole logical operation budget, including credential acquisition and decoding. */
  deadlineMs: number;
  mapFailure?: VendorFailureMapper;
}

/** Per-call authorization only. No operator source, mutable client credential or
 * default Authorization header can enter this path. decode must consume the body
 * inside this scope; the returned value must not be a lazy stream. */
export async function executeConnectionRequest<T>(
  context: ConnectionExecutionContext,
  request: Omit<PolicyRequest, "signal">,
  decode: (response: Response, signal: AbortSignal) => Promise<T>,
  options: ConnectionRequestOptions,
): Promise<T> {
  if (
    !Number.isSafeInteger(options.deadlineMs) ||
    options.deadlineMs < 1 ||
    options.deadlineMs > 2_147_483_647
  )
    throw new ConnectorFailure({ code: "invalid-request" });
  // Capture caller-owned objects before credential acquisition yields.
  const requestSnapshot = { ...request, headers: { ...request.headers } };
  options = {
    ...options,
    budgetScopes: options.budgetScopes?.map((scope) => ({ ...scope })),
    retryableStatus: options.retryableStatus && new Set(options.retryableStatus),
  };
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), options.deadlineMs);
  const signal = AbortSignal.any([context.signal, deadline.signal]);
  try {
    signal.throwIfAborted();
    const headers = new Headers(requestSnapshot.headers);
    // Reject instead of silently accepting a caller's conflicting account.
    if (headers.has("authorization") || headers.has("proxy-authorization"))
      throw new ConnectorFailure({ code: "invalid-request" });
    const token = await abortable(context.getAccessToken(), signal);
    if (!token || /\s/.test(token)) throw new ConnectorFailure({ code: "not-connected" });
    headers.set("authorization", `Bearer ${token}`);
    const response = await fetchWithPolicy(
      { ...requestSnapshot, headers: Object.fromEntries(headers), signal },
      // Hosted callers own the rate-limit budget. Do not burn it retrying 429.
      { ...options, retryRateLimited: false, returnRateLimitedResponse: true },
    );
    signal.throwIfAborted();
    if (!response.ok) throw new ConnectorFailure(responseFailure(response, options.mapFailure));
    return await abortable(decode(response, signal), signal);
  } catch (error) {
    if (context.signal.aborted) throw new ConnectorFailure({ code: "cancelled" });
    if (deadline.signal.aborted) throw new ConnectorFailure({ code: "timeout" });
    if (error instanceof ConnectorFailure) throw error;
    // A refresh whose answer may still arrive is a short outage,
    // not a missing connection; the caller retries rather than reconnects.
    if (error instanceof TokenRefreshPendingError)
      throw new ConnectorFailure({ code: "unavailable", retryAfterMs: error.retryAfterMs });
    if (error instanceof AuthRequiredError) throw new ConnectorFailure({ code: "not-connected" });
    if (error instanceof KitHttpError) {
      throw new ConnectorFailure({
        code:
          error.kind === "timeout"
            ? "timeout"
            : error.kind === "budget-exhausted"
              ? "budget-exhausted"
              : "rate-limited",
      });
    }
    throw new ConnectorFailure({ code: "unavailable" });
  } finally {
    clearTimeout(timer);
  }
}
