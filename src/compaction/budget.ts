import { isEnvelope, type Envelope } from "./envelope.js";

/** Shaped responses must not exceed 8 KB; p95 target ≤ 8 KB, median ≤ 2 KB. */
export const BUDGET_BYTES = 8 * 1024;

/**
 * The most a caller may ask for with `budget_bytes`.
 * The 8 KB default is tuned for a model reading the answer; a typed caller that
 * parses JSON and projects a few fields per row needs 100 rows in one answer,
 * not five paged calls against the vendor's rate limit. 64 KB holds that with
 * room to spare and still bounds one response.
 */
export const MAX_BUDGET_BYTES = 64 * 1024;

/** Smallest `budget_bytes` accepted; below this not even a hint fits. */
export const MIN_BUDGET_BYTES = 1024;

/**
 * Where a caller-declared budget rides on an envelope between the executor and
 * `wrapHandler`. A symbol key, so `JSON.stringify` never writes it into the
 * answer, and object spread (withHint, applyBudget) carries it along.
 */
export const BUDGET_LIMIT = Symbol.for("@ryanhelms/mcp-kit.budgetBytes");

/** Clamp a requested budget into [MIN_BUDGET_BYTES, MAX_BUDGET_BYTES]. */
export function clampBudget(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return BUDGET_BYTES;
  return Math.min(MAX_BUDGET_BYTES, Math.max(MIN_BUDGET_BYTES, Math.floor(limit)));
}

/** The budget an envelope declares for itself, or the 8 KB default. */
export function budgetOf(result: unknown): number {
  if (typeof result !== "object" || result === null) return BUDGET_BYTES;
  const declared = (result as { [BUDGET_LIMIT]?: unknown })[BUDGET_LIMIT];
  return typeof declared === "number" ? clampBudget(declared) : BUDGET_BYTES;
}

function size(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/**
 * Applied centrally by the registry to every envelope-shaped tool result.
 * If over budget and the data is a list, items are dropped from the tail until
 * it fits, and the envelope says so with a hint.
 */
/**
 * Envelope keys the budget understands, plus the server-generated extensions
 * that tools legitimately attach. These are bounded by construction — a
 * `promote_hint` carries at most five goal-stripped traces and a six-param
 * skeleton — so capping them by byte count would silently break the feature
 * that produces them. (It did: a 1290-byte promote_hint tripped a 1024-byte
 * cap and the learning loop stopped working.)
 */
const KNOWN_KEYS = new Set([
  "data",
  "count",
  "total",
  "nextCursor",
  "truncated",
  "hint",
  "promote_hint",
  "resolved",
  "used_tool",
  "cluster_id",
]);
const MAX_HINT_CHARS = 600;
const MAX_EXTRA_BYTES = 4096;

/**
 * Bounds everything that is neither `data` nor a known server-generated field.
 * The genuinely unbounded risk is model-controlled text — a solve tool attaches an
 * `inference` whose `why` comes straight from the sampled response (model-controlled) — and
 * trimming only `data` let a 1.5 MB response through with truncated=true.
 */
function boundNonData(env: Envelope): void {
  if (typeof env.hint === "string" && env.hint.length > MAX_HINT_CHARS) {
    env.hint = env.hint.slice(0, MAX_HINT_CHARS) + "…[truncated]";
  }
  const extra = env as unknown as Record<string, unknown>;
  for (const key of Object.keys(extra)) {
    if (KNOWN_KEYS.has(key)) continue;
    if (size(extra[key]) > MAX_EXTRA_BYTES) {
      extra[key] = `[omitted — ${key} exceeded ${MAX_EXTRA_BYTES} bytes]`;
    }
  }
}

export function applyBudget(result: unknown, limit: number = BUDGET_BYTES): unknown {
  if (!isEnvelope(result)) return result;
  if (size(result) <= limit) return result;

  if (!Array.isArray(result.data)) {
    // Oversized detail object: keep `data` intact (the caller asked for exactly
    // this record) but still bound the attachments around it.
    const detail: Envelope = { ...result };
    boundNonData(detail);
    return detail;
  }

  const original = result.data;
  const env: Envelope = { ...result };
  boundNonData(env);
  env.truncated = true;
  env.hint ??= "Response exceeded the size budget; narrow with filters or use a smaller limit.";

  // Binary search on the item count. The previous linear scan re-stringified
  // the whole remaining array once per dropped item — 16k items took ~50s and
  // blocked the event loop for every concurrent request.
  const fits = (n: number) => size({ ...env, data: original.slice(0, n), count: n }) <= limit;
  let low = 0;
  let high = original.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }

  env.data = original.slice(0, low);
  env.count = low;
  // Do not invent a `total`: original.length is this page's size, not the
  // collection's, and claiming otherwise tells the model it has seen everything.
  if (low === 0) {
    env.hint =
      "The first item alone exceeds the size budget. Request a single record " +
      "directly, or narrow the fields with query parameters.";
  }
  return env;
}
