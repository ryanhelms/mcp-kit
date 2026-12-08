/**
 * Consistent response envelope for every tool (PRD §8.6).
 * List tools: data is an array, count always present, total when the API
 * reports one, nextCursor when more pages exist.
 * Detail tools: data is a single object; count/total omitted.
 */
export interface Envelope {
  data: unknown;
  count?: number;
  total?: number;
  nextCursor?: string;
  truncated: boolean;
  hint?: string;
  /**
   * More results exist upstream but there is no cursor to reach
   * them, so this page is not the last. Set by executeOp's paginator check.
   */
  partial?: boolean;
}

export interface ListOptions {
  total?: number | undefined;
  nextCursor?: string | undefined;
  hint?: string | undefined;
}

export function listEnvelope(items: unknown[], opts: ListOptions = {}): Envelope {
  const env: Envelope = { data: items, count: items.length, truncated: false };
  if (opts.total !== undefined) env.total = opts.total;
  if (opts.nextCursor !== undefined) env.nextCursor = opts.nextCursor;
  if (opts.hint !== undefined) env.hint = opts.hint;
  return env;
}

export function itemEnvelope(item: unknown, hint?: string): Envelope {
  const env: Envelope = { data: item, truncated: false };
  if (hint !== undefined) env.hint = hint;
  return env;
}

export function isEnvelope(value: unknown): value is Envelope {
  return typeof value === "object" && value !== null && "data" in value && "truncated" in value;
}
