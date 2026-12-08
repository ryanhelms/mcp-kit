import { createHash } from "node:crypto";
import type { TokenSource } from "../auth/tokenSource.js";
import { McpKitError } from "../util/errors.js";
import {
  fetchWithPolicy,
  KitHttpError,
  type PolicyOptions,
  type RateBudgetScope,
} from "./policy.js";
import type { RateLimit } from "./rate-limit.js";

/*
 * The base vendor client. What every server's client did the same way lives here:
 * the origin guard, bearer auth, a JSON or multipart body, redirects refused,
 * the kit's policy (retries, capped Retry-After, timeout, pacing), the last
 * rate-limit reading, and the response headers handed back for shaping.
 * What stays vendor-side: the base URL, extra headers (Notion-Version), which
 * statuses retry, and the English of each error (the `mapError` hook).
 */

/** A short, stable, one-way hash of a token: a bucket or cache key, never the token. */
export function tokenKey(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 32);
}

export interface VendorRequestOptions {
  method?: string;
  query?: Record<string, string | number | boolean | undefined>;
  /** JSON-encoded. Ignored on GET. */
  body?: unknown;
  /** A multipart/form-data body. fetch sets the Content-Type with its boundary. */
  form?: FormData;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** The Content-Type of a JSON `body`. Default "application/json". */
  contentType?: string;
}

/** One answered request: the parsed body, and what shaping may need from the response. */
export interface VendorResponse<T> {
  data: T;
  status: number;
  headers: Headers;
}

/** A final non-2xx response, as the error mapper sees it. */
export interface VendorErrorInput {
  status: number;
  url: string;
  method: string;
  /** The body parsed as JSON, or its text when it was not JSON, or `{}` when empty. */
  body: unknown;
  headers: Headers;
}

export interface VendorClientOptions {
  /** "Notion": named in messages. */
  vendorLabel: string;
  /** Every request goes to this origin. A path is resolved against it. */
  baseUrl: string;
  auth: TokenSource;
  /**
   * Other origins a request may name in full, e.g. an upload host. The token
   * is sent to these too, so list only the vendor's own.
   */
  allowedOrigins?: readonly string[];
  /** The auth headers for a token. Default `Authorization: Bearer <token>`. */
  authHeaders?: (token: string) => Record<string, string>;
  /** Sent on every request, e.g. `{ "Notion-Version": "2026-03-11" }`. */
  defaultHeaders?: Record<string, string>;
  /**
   * The Accept header. Default `application/json`. App
   * Configuration documents its own media type.
   */
  accept?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Upper bound on one attempt, and on any one Retry-After wait. Default 30 s. */
  deadlineMs?: number;
  /** Retry a 429 inside the server. Off in bearer mode. Default true. */
  retryRateLimited?: boolean;
  /** Which statuses retry, per method. Default the policy's own set. */
  retryableStatus?: (method: string) => ReadonlySet<number>;
  /** The budget scopes for a token. Default none. */
  budgetScopes?: (tokenKey: string) => readonly RateBudgetScope[];
  /** The rest of the policy (rateLimitFrom, beforeAttempt, maxRetries …). */
  policy?: Omit<
    PolicyOptions,
    | "fetchImpl"
    | "sleep"
    | "timeoutMs"
    | "retryableStatus"
    | "retryRateLimited"
    | "budgetScopes"
    | "onRateLimit"
    | "vendorLabel"
  >;
  /** Maps a final non-2xx response to the error the model sees. */
  mapError?: (input: VendorErrorInput) => Error;
  /** Maps a policy failure (timeout, budget, Retry-After too long). Default: rethrow it. */
  mapPolicyError?: (err: KitHttpError, request: { url: string; method: string }) => Error;
}

export const DEFAULT_VENDOR_DEADLINE_MS = 30_000;

function pathOf(href: string): string {
  try {
    return new URL(href).pathname;
  } catch {
    return href;
  }
}

export class VendorClient {
  readonly baseUrl: string;
  readonly vendorLabel: string;
  private readonly opts: VendorClientOptions;
  private readonly origins: ReadonlySet<string>;
  private readonly deadlineMs: number;
  private lastRateLimit: RateLimit | undefined;

  constructor(opts: VendorClientOptions) {
    this.opts = opts;
    // Trailing slashes trimmed by index, not by a /\/+$/ regex, which is
    // polynomial on a long run of slashes (CodeQL js/polynomial-redos).
    let end = opts.baseUrl.length;
    while (end > 0 && opts.baseUrl[end - 1] === "/") end -= 1;
    this.baseUrl = opts.baseUrl.slice(0, end);
    this.vendorLabel = opts.vendorLabel;
    this.deadlineMs = opts.deadlineMs ?? DEFAULT_VENDOR_DEADLINE_MS;
    this.origins = new Set([
      new URL(this.baseUrl).origin,
      ...(opts.allowedOrigins ?? []).map((o) => new URL(o).origin),
    ]);
  }

  /** What the vendor last said about the budget; reset on every request. */
  get rateLimit(): RateLimit | undefined {
    return this.lastRateLimit;
  }

  /**
   * The URL a request goes to. The origin guard: a full URL (a `next` link
   * from a response, a path a model supplied) on any origin but the vendor's
   * is refused before a token is read, so the token never leaves for it.
   */
  url(path: string, query: VendorRequestOptions["query"] = {}): URL {
    const url = /^[a-z][a-z0-9+.-]*:/i.test(path)
      ? new URL(path)
      : new URL(this.baseUrl + (path.startsWith("/") ? path : `/${path}`));
    if (!this.origins.has(url.origin)) {
      throw new McpKitError(
        `Refusing to send a ${this.vendorLabel} token to ${url.origin}.`,
        `Only ${[...this.origins].join(", ")} may receive it.`,
      );
    }
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url;
  }

  /** The parsed body of a 2xx answer; a mapped error otherwise. */
  async request<T>(path: string, opts: VendorRequestOptions = {}): Promise<T> {
    return (await this.requestWithResponse<T>(path, opts)).data;
  }

  /** As {@link request}, with the status and headers, for shaping that reads them. */
  async requestWithResponse<T>(
    path: string,
    opts: VendorRequestOptions = {},
  ): Promise<VendorResponse<T>> {
    const method = opts.method ?? "GET";
    const url = this.url(path, opts.query);
    const token = await this.opts.auth.getAccessToken();
    const headers: Record<string, string> = {
      ...opts.headers,
      ...this.opts.defaultHeaders,
      ...(this.opts.authHeaders?.(token) ?? { Authorization: `Bearer ${token}` }),
      Accept: this.opts.accept ?? "application/json",
    };
    let body: string | FormData | undefined;
    if (opts.form !== undefined) {
      body = opts.form;
    } else if (opts.body !== undefined && method !== "GET") {
      body = JSON.stringify(opts.body);
      headers["Content-Type"] = opts.contentType ?? "application/json";
    }

    this.lastRateLimit = undefined;
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const retryable = this.opts.retryableStatus?.(method);
    let res: Response;
    try {
      res = await fetchWithPolicy(
        { url: url.href, method, headers, body, ...(opts.signal ? { signal: opts.signal } : {}) },
        {
          ...this.opts.policy,
          // A redirect must not carry the token to another host.
          fetchImpl: (input, init) => fetchImpl(input, { ...init, redirect: "error" }),
          ...(this.opts.sleep ? { sleep: this.opts.sleep } : {}),
          timeoutMs: this.deadlineMs,
          maxRetryDelayMs: this.opts.policy?.maxRetryDelayMs ?? this.deadlineMs,
          ...(retryable ? { retryableStatus: retryable } : {}),
          retryRateLimited: this.opts.retryRateLimited ?? true,
          ...(this.opts.budgetScopes
            ? { budgetScopes: this.opts.budgetScopes(tokenKey(token)) }
            : {}),
          onRateLimit: (rateLimit) => {
            this.lastRateLimit = rateLimit;
          },
          vendorLabel: this.vendorLabel,
        },
      );
    } catch (err) {
      if (err instanceof KitHttpError && this.opts.mapPolicyError) {
        throw this.opts.mapPolicyError(err, { url: url.href, method });
      }
      throw err;
    }

    if (res.ok) {
      const text = res.status === 204 ? "" : await res.text();
      return {
        data: (text === "" ? undefined : JSON.parse(text)) as T,
        status: res.status,
        headers: res.headers,
      };
    }
    const text = await res.text().catch(() => "");
    let parsed: unknown = {};
    if (text !== "") {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    const input: VendorErrorInput = {
      status: res.status,
      url: url.href,
      method,
      body: parsed,
      headers: res.headers,
    };
    throw (
      this.opts.mapError?.(input) ??
      new McpKitError(
        `${this.vendorLabel} request failed with HTTP ${res.status} for ${pathOf(url.href)}.`,
      )
    );
  }
}
