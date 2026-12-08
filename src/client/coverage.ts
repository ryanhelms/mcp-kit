import { z } from "zod";
import { CompletenessSchema } from "../contracts/index.js";
import { abortable } from "../util/cancellation.js";
import { ConnectorFailure } from "./execution.js";

const boundedHeader = z.string().max(2048);
export const OriginFreshnessSchema = z.strictObject({
  observedAt: z.number().int().nonnegative(),
  etag: boundedHeader.optional(),
  lastModified: boundedHeader.optional(),
  date: boundedHeader.optional(),
  expires: boundedHeader.optional(),
  cacheControl: boundedHeader.optional(),
  vary: boundedHeader.optional(),
  ageSeconds: z.number().int().nonnegative().optional(),
});
export type OriginFreshness = z.infer<typeof OriginFreshnessSchema>;

/** Origin evidence, not a freshness decision. Cache policy remains host-owned.
 * Oversized headers are omitted rather than silently truncated into validators. */
export function originFreshness(headers: Headers, observedAt = Date.now()): OriginFreshness {
  const out: Record<string, unknown> = { observedAt };
  for (const [key, header] of Object.entries({
    etag: "etag",
    lastModified: "last-modified",
    date: "date",
    expires: "expires",
    cacheControl: "cache-control",
    vary: "vary",
  })) {
    const value = headers.get(header);
    if (value !== null && value.length <= 2048) out[key] = value;
  }
  const age = headers.get("age");
  if (age !== null && /^\d+$/.test(age) && Number.isSafeInteger(Number(age)))
    out.ageSeconds = Number(age);
  return OriginFreshnessSchema.parse(out);
}

export interface ResultPage<T> {
  items: readonly T[];
  /** Adapter must explicitly prove completion; missing cursor alone is not proof. */
  state: "complete" | "more" | "truncated";
  nextCursor?: string;
  total?: number;
  freshness?: OriginFreshness;
}
export interface PageBudget {
  maxPages: number;
  maxItems: number;
  deadlineMs: number;
  signal: AbortSignal;
  cursor?: string;
  /**
   * What a fetch error that is not a ConnectorFailure becomes.
   * `"opaque"` (the default) throws
   * `ConnectorFailure({ code: "unavailable" })`, so nothing of the vendor's
   * message crosses a contract boundary. `"original"` rethrows the fetch's
   * own error unchanged, for a server whose tools map vendor errors
   * themselves (a vendor-specific API error class). Cancellation, the deadline and
   * ConnectorFailure codes are handled the same either way.
   *
   * With `"original"` the server owns what the model and the logs see: the
   * kit no longer reduces the error to a code, so a vendor message that
   * echoes a token, a request body or a private id reaches whatever the
   * server's tool does with it. Map the error to safe text before it leaves
   * the tool, as the vendor client's own error mapping already should.
   */
  vendorErrors?: "opaque" | "original";
}
export interface PageCollection<T> {
  items: T[];
  completeness: z.infer<typeof CompletenessSchema>;
  /** Each validator applies to its page, never to the combined collection. */
  pages: Array<{ cursor?: string; returned: number; freshness?: OriginFreshness }>;
}

/** Bounded sequential transport pagination only: no deduplication, business
 * aggregation, account selection, cache reuse or rate-budget ownership. */
export async function collectPages<T>(
  fetchPage: (input: {
    cursor?: string;
    limit: number;
    signal: AbortSignal;
  }) => Promise<ResultPage<T>>,
  input: PageBudget,
): Promise<PageCollection<T>> {
  const budget = { ...input };
  for (const [value, maximum] of [
    [budget.maxPages, 1000],
    [budget.maxItems, 100_000],
    [budget.deadlineMs, 2_147_483_647],
  ]) {
    if (!Number.isSafeInteger(value) || value! < 1 || value! > maximum!)
      throw new ConnectorFailure({ code: "invalid-request" });
  }
  if (budget.cursor !== undefined && (!budget.cursor || budget.cursor.length > 512))
    throw new ConnectorFailure({ code: "invalid-request" });
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), budget.deadlineMs);
  const signal = AbortSignal.any([budget.signal, timeout.signal]);
  const items: T[] = [];
  const pages: PageCollection<T>["pages"] = [];
  const visited = new Set<string | undefined>();
  let cursor = budget.cursor;
  let total: number | undefined;
  let totalChanged = false;
  const finish = (
    state: "complete" | "partial" | "truncated",
    reason?: "pagination" | "budget" | "timeout" | "unavailable" | "upstream-truncation",
    nextCursor?: string,
  ): PageCollection<T> => ({
    items,
    pages,
    completeness: CompletenessSchema.parse({
      state,
      returned: items.length,
      ...(!totalChanged && total !== undefined && total >= items.length ? { total } : {}),
      ...(state === "complete"
        ? {}
        : { reason, ...(nextCursor === undefined ? {} : { nextCursor }) }),
    }),
  });
  try {
    for (let pageNumber = 0; pageNumber < budget.maxPages; pageNumber++) {
      if (budget.signal.aborted) throw new ConnectorFailure({ code: "cancelled" });
      if (signal.aborted) return finish("partial", "timeout", cursor);
      if (visited.has(cursor)) return finish("partial", "pagination", cursor);
      visited.add(cursor);
      let page: ResultPage<T>;
      try {
        page = await abortable(
          fetchPage({ cursor, limit: budget.maxItems - items.length, signal }),
          signal,
        );
      } catch (error) {
        if (budget.signal.aborted) throw new ConnectorFailure({ code: "cancelled" });
        if (timeout.signal.aborted) return finish("partial", "timeout", cursor);
        if (error instanceof ConnectorFailure) {
          const code = error.toJSON().code;
          if (code === "budget-exhausted" || code === "rate-limited")
            return finish("partial", "budget", cursor);
          if (code === "timeout" || code === "unavailable") return finish("partial", code, cursor);
          throw error; // Authorization failures and cancellation never return old data.
        }
        if (budget.vendorErrors === "original") throw error;
        throw new ConnectorFailure({ code: "unavailable" });
      }
      if (
        !page ||
        !Array.isArray(page.items) ||
        !["complete", "more", "truncated"].includes(page.state) ||
        (page.nextCursor !== undefined && (!page.nextCursor || page.nextCursor.length > 512)) ||
        (page.total !== undefined && (!Number.isSafeInteger(page.total) || page.total < 0))
      )
        throw new ConnectorFailure({ code: "invalid-request" });
      const freshness =
        page.freshness === undefined ? undefined : OriginFreshnessSchema.parse(page.freshness);
      if (page.total !== undefined) {
        if (total !== undefined && page.total !== total) totalChanged = true;
        total = page.total;
      }
      const retained = page.items.slice(0, budget.maxItems - items.length);
      for (const item of retained) items.push(item);
      pages.push({
        ...(cursor === undefined ? {} : { cursor }),
        returned: retained.length,
        ...(freshness === undefined ? {} : { freshness }),
      });
      // A next-page cursor would skip the omitted tail. Do not advertise it.
      if (retained.length < page.items.length) return finish("truncated", "budget");
      if (page.state === "truncated")
        return finish("truncated", "upstream-truncation", page.nextCursor);
      if (page.state === "complete") {
        if (
          page.nextCursor !== undefined ||
          totalChanged ||
          (total !== undefined && total !== items.length)
        )
          return finish("partial", "pagination", page.nextCursor);
        return finish("complete");
      }
      if (page.nextCursor === undefined) return finish("partial", "pagination");
      cursor = page.nextCursor;
      if (items.length >= budget.maxItems) return finish("partial", "budget", cursor);
    }
    return finish("partial", "budget", cursor);
  } finally {
    clearTimeout(timer);
  }
}
