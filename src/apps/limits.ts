/*
 * Wire limits for a view's data.
 *
 * A host may draw a view only while the whole activity (the view's URI,
 * the tool's input, its data, its summary and `_meta`) is under 32,000
 * characters; past that the person sees the summary as text. So a view's data
 * is cut on the server, and every cut is counted in the data, so the view can
 * say what it left out.
 */

/** The limit on one view activity a host may enforce, in characters. */
export const WIRE_LIMIT_CHARS = 32_000;
/** What a view's data may take of it, in bytes of JSON. */
export const VIEW_DATA_BUDGET_BYTES = 24_000;
/** What a view's summary may take of it, in characters. The rest is the input, the URI and `_meta`. */
export const SUMMARY_LIMIT_CHARS = 2_000;

/** Bytes of a value as UTF-8 JSON. */
export function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/** Cuts text to `limit` characters, whole code points, ending in "…" when cut. */
export function cutText(text: string, limit: number): { text: string; cut: boolean } {
  const chars = [...text];
  if (chars.length <= limit) return { text, cut: false };
  return { text: `${chars.slice(0, Math.max(limit - 1, 0)).join("")}…`, cut: true };
}

/**
 * Keeps the longest prefix of `items` whose JSON fits `budgetBytes` beside
 * `base` (the rest of the data), and counts what it left out.
 */
export function fitItems<T>(
  items: readonly T[],
  budgetBytes: number,
  base: unknown = {},
): { items: T[]; omitted: number } {
  const baseBytes = jsonBytes(base);
  let used = baseBytes + 2;
  const kept: T[] = [];
  for (const item of items) {
    const size = jsonBytes(item) + (kept.length > 0 ? 1 : 0);
    if (used + size > budgetBytes) break;
    used += size;
    kept.push(item);
  }
  return { items: kept, omitted: items.length - kept.length };
}

/**
 * The longest prefix of `markdown`, in whole characters, whose JSON form fits
 * in `room` bytes. A cut lands on a line break when one is within the last
 * 400 characters, so the view does not end mid-word or mid-line.
 */
export function fitMarkdown(markdown: string, room: number): string {
  if (jsonBytes(markdown) <= room) return markdown;
  const chars = [...markdown];
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (jsonBytes(chars.slice(0, mid).join("")) <= room) low = mid;
    else high = mid - 1;
  }
  const cut = chars.slice(0, low).join("");
  const lineEnd = cut.lastIndexOf("\n");
  return lineEnd > cut.length - 400 && lineEnd > 0 ? cut.slice(0, lineEnd) : cut;
}
