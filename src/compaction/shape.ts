/** Field projection and truncation helpers */

export const FREE_TEXT_LIMIT = 500;

/**
 * Truncates free text to 500 chars with an explicit marker.
 * Pass the tool that returns the full text so the model knows where to go.
 */
export function truncateText(
  text: string | null | undefined,
  fullTextTool?: string,
): string | null {
  if (text == null) return null;
  if (text.length <= FREE_TEXT_LIMIT) return text;
  const suffix = fullTextTool ? `…[truncated — full text via ${fullTextTool}]` : "…[truncated]";
  return text.slice(0, FREE_TEXT_LIMIT) + suffix;
}

/** Drops keys whose value is undefined — keeps shaped objects dense. */
export function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key as keyof T] = value as T[keyof T];
  }
  return out;
}
