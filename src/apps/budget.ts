/* The dual budget.
 *
 * One result, two audiences. The summary is the model's copy and keeps the
 * kit's 8 KB model budget. The data is the view's copy and gets a UI budget of
 * up to 64 KB; rows past it are cut from the tail and a cursor reaches the
 * rest. Neither budget touches the other's half.
 */
import { BUDGET_BYTES, MAX_BUDGET_BYTES, clampBudget } from "../compaction/budget.js";
import { McpKitError } from "../util/errors.js";

/** The model's budget for a view's summary: the kit's 8 KB. */
export const MODEL_BUDGET_BYTES = BUDGET_BYTES;

/** The largest UI budget for a view's data: 64 KB. Hosts may cap lower (32 KB is common). */
export const UI_BUDGET_BYTES = MAX_BUDGET_BYTES;

const ELLIPSIS = "…";

function bytes(value: unknown): number {
  return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
}

/** Cuts a summary to the model budget on a character boundary, ending in "…". */
export function capSummary(
  text: string,
  limit: number = MODEL_BUDGET_BYTES,
): { text: string; truncated: boolean } {
  if (bytes(text) <= limit) return { text, truncated: false };
  const room = limit - bytes(ELLIPSIS);
  let used = 0;
  let out = "";
  for (const ch of text) {
    const size = bytes(ch);
    if (used + size > room) break;
    used += size;
    out += ch;
  }
  return { text: out + ELLIPSIS, truncated: true };
}

export interface ViewBudgetOptions {
  /** The UI budget in bytes, clamped to 1 KB..64 KB. Default 64 KB. */
  budgetBytes?: number | undefined;
  /** The top-level array the budget may cut. Without it, over-budget data is an error. */
  rowsKey?: string | undefined;
  /** The cursor for the rows that were cut, given how many were kept. */
  cursorAfter?: ((kept: number) => string) | undefined;
  /** The tool name, for the error. */
  name: string;
}

export interface ViewBudgetResult {
  data: Record<string, unknown>;
  truncated: boolean;
  /** How many rows were kept, when rows were cut. */
  kept?: number;
  nextCursor?: string;
}

/**
 * Fits `data` into the UI budget by dropping whole rows from the tail of
 * `data[rowsKey]` (binary search, as applyBudget does). The data keeps its
 * schema: the cut is reported beside it, on `_meta`, not inside it.
 */
export function applyViewBudget(
  data: Record<string, unknown>,
  opts: ViewBudgetOptions,
): ViewBudgetResult {
  const limit = clampBudget(opts.budgetBytes ?? UI_BUDGET_BYTES);
  const size = bytes(data);
  if (size <= limit) return { data, truncated: false };
  const rows = opts.rowsKey === undefined ? undefined : data[opts.rowsKey];
  if (opts.rowsKey === undefined || !Array.isArray(rows)) {
    throw new McpKitError(
      `${opts.name} returned ${size} bytes of data, over its ${limit}-byte UI budget.`,
      "Declare rowsKey on the view so the kit can cut rows and hand back a cursor, or return less.",
    );
  }
  const key = opts.rowsKey;
  const fits = (n: number) => bytes({ ...data, [key]: rows.slice(0, n) }) <= limit;
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  if (low === 0 && !fits(0)) {
    throw new McpKitError(
      `${opts.name} returned data over its ${limit}-byte UI budget even with no rows.`,
      "Return less beside the rows.",
    );
  }
  const out: ViewBudgetResult = {
    data: { ...data, [key]: rows.slice(0, low) },
    truncated: true,
    kept: low,
  };
  const cursor = opts.cursorAfter?.(low);
  if (cursor !== undefined) out.nextCursor = cursor;
  return out;
}
