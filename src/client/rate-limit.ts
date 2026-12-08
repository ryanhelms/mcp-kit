/* What the vendor says is left, carried out to the caller in `_meta`.
 *
 * VENDORS SPELL THE HEADERS DIFFERENTLY. APS says `X-RateLimit-Remaining`;
 * Procore says `X-Rate-Limit-Remaining` — one hyphen apart. Header lookup is
 * case-insensitive but not hyphen-insensitive, so a name copied between two
 * servers silently reads nothing, and the result is a budget that is always
 * absent rather than an error anyone would notice. That is why the kit takes a
 * vendor `rateLimitFrom` hook instead of hard-coding names.
 */

/** What is left, as the vendor reported it on the last call. */
export interface RateLimit {
  /** Calls left in the current window. */
  remaining?: number;
  /** The window's ceiling, where the vendor states it. */
  limit?: number;
  /** Epoch ms when the window resets, where the vendor states it. */
  resetsAt?: number;
  /** Present only when the vendor explicitly asked us to wait. */
  retryAfterMs?: number;
}

export type RateLimitReader = (headers: Headers) => RateLimit | undefined;

/** A header as a finite number, or undefined — never NaN, which serialises to
 *  `null` and reads as "the vendor said zero". */
export function headerNumber(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

/** Parses Retry-After as either delta-seconds or an HTTP-date (RFC 7231). */
export function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  const date = Date.parse(header);
  if (Number.isFinite(date)) {
    const delta = date - Date.now();
    return delta > 0 ? delta : undefined;
  }
  return undefined;
}

/**
 * Reader for the common `X-RateLimit-*` spelling (APS). Vendors with another
 * spelling (Procore's `X-Rate-Limit-*` + `X-Rate-Limit-Reset`) write their
 * own ten-line reader and pass it to the policy.
 */
export function xRateLimitReader(headers: Headers): RateLimit | undefined {
  const remaining = headerNumber(headers.get("X-RateLimit-Remaining"));
  const limit = headerNumber(headers.get("X-RateLimit-Limit"));
  const retryAfter = retryAfterMs(headers.get("Retry-After"));
  if (remaining === undefined && limit === undefined && retryAfter === undefined) {
    return undefined;
  }
  return {
    ...(remaining === undefined ? {} : { remaining }),
    ...(limit === undefined ? {} : { limit }),
    ...(retryAfter === undefined ? {} : { retryAfterMs: retryAfter }),
  };
}
