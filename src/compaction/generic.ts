import { itemEnvelope, listEnvelope, type Envelope } from "./envelope.js";
import { FREE_TEXT_LIMIT, truncateText } from "./shape.js";
import { nextOffsetCursor, nextVendorCursor } from "./cursor.js";

/**
 * Shapes ANY vendor payload into the standard envelope without a
 * per-endpoint allow-list . Three upstream shapes:
 *
 * 1. JSON:API (Data Management): { data: [...|{...}], links, meta } —
 *    resource objects flattened (id/type + attributes merged up, single-id
 *    relationships collapsed to `<name>Id`), `links.next` → nextCursor,
 *    `meta.warnings` surfaced as hint when the list is empty.
 * 2. Construction offset pages: { results: [...], pagination: {limit, offset,
 *    totalResults} } → total + nextCursor.
 * 3. Opaque-cursor pages (Notion): { results: [...], next_cursor, has_more } →
 *    nextCursor is the vendor's token; none when has_more is false.
 * 4. Anything else: noise-stripped, depth-limited, text-truncated.
 */

const NOISE = new Set(["links", "jsonapi", "meta", "permittedActions", "permittedAttributes"]);

function flattenRelationships(rel: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof rel !== "object" || rel === null) return out;
  for (const [name, value] of Object.entries(rel as Record<string, unknown>)) {
    const data = (value as { data?: { id?: unknown } | { id?: unknown }[] } | null)?.data;
    if (Array.isArray(data)) {
      const ids = data.map((d) => d?.id).filter((id) => id !== undefined);
      if (ids.length > 0) out[`${name}Ids`] = ids;
    } else if (data && data.id !== undefined) {
      out[`${name}Id`] = data.id;
    }
  }
  return out;
}

function isJsonApiResource(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "attributes" in value &&
    typeof (value as { attributes?: unknown }).attributes === "object"
  );
}

/**
 * Depth budgets. Lists get tight limits — that is what keeps the median
 * response under 2 KB. Detail reads (a single object) get deeper ones: the
 * caller has already narrowed to one record and wants its contents. Model
 * Derivative payloads in particular nest the useful array three levels down,
 * and the list budget replaced it with a `[N items]` placeholder.
 */
interface DepthLimits {
  array: number;
  object: number;
  /** Free text longer than this is cut; `Infinity` keeps it whole. */
  text: number;
}
const LIST_LIMITS: DepthLimits = { array: 2, object: 3, text: FREE_TEXT_LIMIT };
const DETAIL_LIMITS: DepthLimits = { array: 4, object: 5, text: FREE_TEXT_LIMIT };

/**
 * A `*.get` read with `detail: true`, for a
 * host's record view. Free text is kept whole, and the depth
 * reaches an RFI's responses → createdBy and a submittal's steps → tasks →
 * assignedTo.
 */
const FULL_LIMITS: DepthLimits = { array: 6, object: 7, text: Infinity };

/** The response budget for a detail read, against 8 KB for lists. */
export const DETAIL_BUDGET_BYTES = 32 * 1024;

/** Text limits tried in turn when a detail record is over its budget. */
const DETAIL_TEXT_FALLBACKS = [8000, 4000, 2000, 1000];

function cutText(text: string, limit: number): string {
  if (limit === FREE_TEXT_LIMIT) return truncateText(text) ?? text;
  return text.length <= limit ? text : text.slice(0, limit) + "…[truncated]";
}

/**
 * Pre-split `fields` dot-paths, or `undefined` for ordinary
 * shaping. Required at every call so that a new call site has to decide.
 */
type Paths = string[][] | undefined;

function shapeValue(value: unknown, depth: number, limits: DepthLimits, paths: Paths): unknown {
  if (paths !== undefined && typeof value === "object" && value !== null && !Array.isArray(value)) {
    return shapeProjected(value, limits, paths);
  }
  if (value == null) return value;
  if (typeof value === "string") return cutText(value, limits.text);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    if (depth >= limits.array) return `[${value.length} items, omitted — narrow the query]`;
    return value.map((item) => shapeValue(item, depth + 1, limits, undefined));
  }
  if (typeof value === "object") {
    if (isJsonApiResource(value)) {
      return shapeValue(flattenJsonApiResource(value), depth, limits, undefined);
    }
    const obj = value as Record<string, unknown>;
    if (depth >= limits.object) {
      return `{${Object.keys(obj).length} keys, omitted — fetch this record directly}`;
    }
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(obj)) {
      if (NOISE.has(key) || val === undefined) continue;
      if (Array.isArray(val) && val.length === 0) continue;
      out[key] = shapeValue(val, depth + 1, limits, undefined);
    }
    return out;
  }
  return String(value);
}

/**
 * Keep only the named paths of one row, before the depth limits.
 * Walking a named path costs no depth, so `properties.Name.title.plain_text`
 * survives however deep it sits. The value at the end of a path is shaped as
 * a top-level key of the row would be, so a one-segment path gives exactly
 * what shaping then projecting gave. Paths name keys as the shaped row has
 * them (noise stripped, JSON:API attributes merged up), and absent keys or a
 * path that meets a scalar early are left out, as `projectRow` does.
 */
function shapeProjected(value: unknown, limits: DepthLimits, paths: string[][]): unknown {
  if (Array.isArray(value)) return value.map((item) => shapeProjected(item, limits, paths));
  if (typeof value !== "object" || value === null) return undefined;
  const obj = isJsonApiResource(value)
    ? flattenJsonApiResource(value)
    : (value as Record<string, unknown>);
  const byHead = new Map<string, string[][]>();
  for (const [head, ...rest] of paths) {
    if (head === undefined) continue;
    const group = byHead.get(head) ?? [];
    group.push(rest);
    byHead.set(head, group);
  }
  const out: Record<string, unknown> = {};
  for (const [head, rests] of byHead) {
    if (NOISE.has(head) || !Object.prototype.hasOwnProperty.call(obj, head)) continue;
    const child = obj[head];
    if (child === undefined || (Array.isArray(child) && child.length === 0)) continue;
    // `a` and `a.b` together: the whole of `a` was asked for.
    if (rests.some((rest) => rest.length === 0)) {
      out[head] = shapeValue(child, 1, limits, undefined);
      continue;
    }
    const picked = shapeProjected(child, limits, rests);
    if (picked !== undefined) out[head] = picked;
  }
  return out;
}

function flattenJsonApiResource(resource: Record<string, unknown>): Record<string, unknown> {
  const attributes =
    typeof resource.attributes === "object" && resource.attributes !== null
      ? (resource.attributes as Record<string, unknown>)
      : {};
  return {
    id: resource.id,
    type: resource.type,
    ...attributes,
    ...flattenRelationships(resource.relationships),
  };
}

function splitFields(fields: readonly string[] | undefined): Paths {
  if (fields === undefined) return undefined;
  const paths = fields.map((f) => f.split(".").filter((s) => s !== "")).filter((s) => s.length > 0);
  return paths.length > 0 ? paths : undefined;
}

interface JsonApiBody {
  data?: unknown;
  links?: { next?: { href?: string } };
  meta?: { warnings?: { HttpStatusCode?: string; Detail?: string; ErrorCode?: string }[] };
}

interface OffsetBody {
  /** Most construction APIs key the page `results`; Forms keys it `data`. */
  results?: unknown[];
  data?: unknown[];
  pagination?: {
    limit?: number;
    offset?: number;
    totalResults?: number;
    /** Forms and Assets hand back an opaque next-page URL instead of an offset. */
    nextUrl?: string | null;
  };
  /** Opaque-cursor pages (Notion): the token to send back, and whether there is more. */
  next_cursor?: unknown;
  has_more?: unknown;
}

export interface CursorHints {
  /** 0-based DM page number the request used (for links.next → nextCursor). */
  page?: number | undefined;
  /** Limits for a single-record payload. Lists always get the list limits. */
  itemLimits?: DepthLimits | undefined;
  /**
   * Dot-paths to keep on each row (or on the record), applied
   * before the depth limits so a named deep path is not cut to a placeholder.
   */
  fields?: readonly string[] | undefined;
}

/** Upstream warnings are signal whenever present — not only on an empty list. */
function warningHint(
  warnings: { HttpStatusCode?: string; Detail?: string; ErrorCode?: string }[],
  partial: boolean,
): string | undefined {
  if (warnings.length === 0) return undefined;
  const detail = warnings
    .map((w) => `${w.ErrorCode ?? w.HttpStatusCode ?? "?"}: ${w.Detail ?? ""}`)
    .join("; ")
    .slice(0, 300);
  return partial
    ? `Partial result — some sources rejected the request: ${detail}`
    : `Upstream warnings: ${detail}`;
}

export function compactUnknown(body: unknown, hints: CursorHints = {}): Envelope {
  const itemLimits = hints.itemLimits ?? DETAIL_LIMITS;
  const paths = splitFields(hints.fields);
  if (Array.isArray(body)) {
    // A bare array is one page; body.length is the page size, not the
    // collection size, so do not assert a `total` we cannot know.
    return listEnvelope(body.map((item) => shapeValue(item, 0, LIST_LIMITS, paths)));
  }
  if (typeof body === "object" && body !== null) {
    const jsonApi = body as JsonApiBody;
    if ("data" in jsonApi && ("jsonapi" in jsonApi || "links" in jsonApi || "meta" in jsonApi)) {
      const hasNext = jsonApi.links?.next?.href !== undefined;
      const nextCursor = hasNext ? String((hints.page ?? 0) + 1) : undefined;
      if (Array.isArray(jsonApi.data)) {
        const hint = warningHint(jsonApi.meta?.warnings ?? [], jsonApi.data.length > 0);
        return listEnvelope(
          jsonApi.data.map((item) => shapeValue(item, 0, LIST_LIMITS, paths)),
          { nextCursor, hint },
        );
      }
      const env = itemEnvelope(shapeValue(jsonApi.data, 0, itemLimits, paths));
      if (nextCursor !== undefined) env.nextCursor = nextCursor;
      return env;
    }
    // Bare `{ data: … }` with no JSON:API envelope — Model Derivative's shape.
    // Unwrap it so the payload does not burn a depth level on the wrapper.
    if ("data" in jsonApi && Object.keys(jsonApi).length === 1) {
      return itemEnvelope(shapeValue(jsonApi.data, 0, itemLimits, paths));
    }
    const offset = body as OffsetBody;
    // An offset page keys its rows `results` (issues, RFIs, submittals, cost)
    // or `data` (forms). Without the second spelling a Forms page fell through
    // to the item path: no count, no total, no cursor, and the empty array was
    // dropped as noise leaving a bare {pagination}. Observed live.
    const pageRows = Array.isArray(offset.results)
      ? offset.results
      : offset.pagination !== undefined && Array.isArray(offset.data)
        ? offset.data
        : undefined;
    if (pageRows) {
      const p = offset.pagination;
      // An opaque-cursor page (Notion) has no `pagination`; its
      // `next_cursor`/`has_more` were dropped here with no marker before.
      if (p === undefined && ("next_cursor" in offset || "has_more" in offset)) {
        const nextCursor = nextVendorCursor(offset.next_cursor, offset.has_more);
        return listEnvelope(
          pageRows.map((item) => shapeValue(item, 0, LIST_LIMITS, paths)),
          {
            nextCursor,
            hint:
              nextCursor === undefined && offset.has_more === true
                ? "More pages exist upstream, but the response carried no next_cursor to continue from."
                : undefined,
          },
        );
      }
      return listEnvelope(
        pageRows.map((item) => shapeValue(item, 0, LIST_LIMITS, paths)),
        {
          total: p?.totalResults,
          nextCursor:
            p?.offset !== undefined && p?.limit !== undefined
              ? nextOffsetCursor(p.offset, p.limit, p.totalResults)
              : undefined,
          // Some services report "more" only via an opaque nextUrl.
          hint:
            p?.nextUrl != null && p.offset === undefined
              ? "More pages exist upstream, but this endpoint paginates by an opaque nextUrl rather than offset."
              : undefined,
        },
      );
    }
  }
  return itemEnvelope(shapeValue(body, 0, itemLimits, paths));
}

function size(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/**
 * Shape a single record in full, for a `*.get` read with `detail: true`.
 * Free text is kept whole and the depth limits are
 * relaxed. If the record is still over {@link DETAIL_BUDGET_BYTES}, long text
 * is cut in steps until it fits, ending at the ordinary detail shape, and the
 * envelope says so with `truncated: true`.
 *
 * A payload that turns out to be a page of rows gets the list shape, as before.
 */
export function compactDetail(body: unknown, hints: CursorHints = {}): Envelope {
  const whole = compactUnknown(body, { ...hints, itemLimits: FULL_LIMITS });
  if (Array.isArray(whole.data) || size(whole) <= DETAIL_BUDGET_BYTES) return whole;

  for (const text of DETAIL_TEXT_FALLBACKS) {
    const env = compactUnknown(body, { ...hints, itemLimits: { ...FULL_LIMITS, text } });
    if (size(env) <= DETAIL_BUDGET_BYTES) {
      env.truncated = true;
      env.hint = `Record exceeded the 32 KB detail budget; free text was cut at ${text} characters.`;
      return env;
    }
  }
  const env = compactUnknown(body, hints);
  env.truncated = true;
  env.hint =
    `Record exceeded the 32 KB detail budget; free text was cut at ${FREE_TEXT_LIMIT} ` +
    "characters and deep nesting was collapsed.";
  return env;
}
