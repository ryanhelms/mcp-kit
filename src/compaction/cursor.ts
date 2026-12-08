/** Offset-based cursor helpers (construction-style APIs). */
export function offsetFromCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  const n = Number.parseInt(cursor, 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export function nextOffsetCursor(
  offset: number,
  pageSize: number,
  total: number | undefined,
): string | undefined {
  const next = offset + pageSize;
  return total !== undefined && next < total ? String(next) : undefined;
}

/** Page-number cursor helpers (JSON:API style page[number] pagination). */
export function pageFromCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  const n = Number.parseInt(cursor, 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/**
 * Opaque vendor cursor helper: Notion-style `{ next_cursor, has_more }`.
 * The vendor's own token is the envelope's `nextCursor`, passed back verbatim as
 * the cursor param. There is none when the vendor says `has_more: false`, or
 * when it gives no usable token.
 */
export function nextVendorCursor(nextCursor: unknown, hasMore: unknown): string | undefined {
  if (hasMore === false) return undefined;
  return typeof nextCursor === "string" && nextCursor.length > 0 ? nextCursor : undefined;
}
