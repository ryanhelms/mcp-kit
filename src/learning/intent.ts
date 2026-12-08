export type IntentConfidence = "high" | "medium" | "low";

/** Model-inferred plan. The server validates and executes; it does not parse English. */
export interface Intent {
  cluster_id: string;
  endpoint_id: string;
  args: Record<string, string>;
  confidence: IntentConfidence;
}

/**
 * Trims leading/trailing underscores by index scan. The obvious
 * `/^_+|_+$/g` is quadratic on adversarial underscore runs (CodeQL
 * js/polynomial-redos), and this function takes model-controlled input.
 */
export function trimUnderscores(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && s[start] === "_") start++;
  while (end > start && s[end - 1] === "_") end--;
  return s.slice(start, end);
}

export const CLUSTER_ID = /^[a-z][a-z0-9_]{0,64}$/;

export function slugCluster(raw: string): string {
  const s = trimUnderscores(raw.toLowerCase().replace(/[^a-z0-9]+/g, "_")).slice(0, 64);
  return s.length ? s : "intent";
}
