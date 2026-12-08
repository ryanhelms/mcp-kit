import { BUDGET_LIMIT, clampBudget } from "../compaction/budget.js";
import { isEnvelope } from "../compaction/envelope.js";
import { compactDetail, compactUnknown, type CursorHints } from "../compaction/generic.js";
import { projectEnvelope } from "../compaction/project.js";
import { collectPages, type PageBudget, type PageCollection } from "../client/coverage.js";
import type { VendorClient } from "../client/vendorClient.js";
import { McpKitError } from "../util/errors.js";
import { catalogGroupOf, groupedOriginalOf, groupPaginatorFor } from "./groups.js";
import { pageFetcher, type PageReading, type PageRequest, type Paginator } from "./paginate.js";
import type { SiteBinding } from "./site.js";
import type { CatalogIndex, CatalogOp } from "./types.js";

const PATH_PARAM = /\{([a-z0-9_]+)\}/gi;

/** Intent/meta keys that must never leak into the HTTP query. */
const BASE_RESERVED = new Set([
  "args",
  "endpoint_id",
  "cluster_id",
  "confidence",
  "goal",
  "confirm",
  "body",
]);

/**
 * Everything vendor-shaped about executing a catalog op, injected once by the
 * vendor and threaded through (the kit's headersFor/shapePayload hooks).
 */
export interface ExecuteHooks {
  /** The vendor client call — bearer auth, base URL, retry policy live there. */
  request: (
    url: string,
    opts: {
      method: CatalogOp["method"];
      query: Record<string, string | undefined>;
      headers: Record<string, string>;
      body?: unknown;
    },
  ) => Promise<unknown>;
  /**
   * Shapes the raw payload for the model. Default: the kit's compactUnknown.
   * The op is passed third and `hints.fields` carries a requested
   * projection, so a hook can shape per op and project before its own depth
   * limits. A two-argument hook keeps working; the kit still projects its
   * result afterwards.
   */
  shapePayload?: (payload: unknown, hints: CursorHints, op: CatalogOp) => unknown;
  /** Normalizes an id path param (e.g. forma's b.-prefix forms). Identity by default. */
  normalizeId?: (name: string, value: string, op: CatalogOp) => string;
  /** Extra headers derived from the op + args (regions, company ids, …). */
  headersFor?: (op: CatalogOp, args: Record<string, string>) => Record<string, string>;
  /**
   * Keys that address a resource rather than filter it (forma: hub_id/
   * project_id/account_id). Once the path is built they are context, not query
   * parameters — forwarding a leftover scope key makes some vendors reject the
   * whole call with a 400 (observed live).
   */
  scopeKeys?: ReadonlySet<string>;
  /**
   * Opt-in context consistency: nested arguments, compiled templates and view
   * cursors cannot replace a caller's value for these keys. Values must be
   * non-empty strings, finite numbers or booleans; comparison uses their
   * serialized strings. Omitted by default to preserve legacy precedence.
   * This does not authorize access or validate vendor-specific ids/aliases.
   */
  protectedContextKeys?: ReadonlySet<string>;
  /** Vendor additions to the reserved set (e.g. "region"). */
  reservedKeys?: ReadonlySet<string>;
  /**
   * As `request`, with the response headers, for a paginator that
   * reads them (a Link header). Used in place of `request` whenever the op
   * has a paginator. `clientRequestHooks` supplies it from a VendorClient.
   */
  requestWithResponse?: (
    url: string,
    opts: {
      method: CatalogOp["method"];
      query: Record<string, string | undefined>;
      headers: Record<string, string>;
      body?: unknown;
      signal?: AbortSignal;
    },
  ) => Promise<{ data: unknown; headers?: Headers | undefined }>;
  /**
   * The vendor client's origin guard. Resolves a path or full URL
   * to the URL a request would go to, and throws for any origin the client
   * would not send its token to (`VendorClient.url`). A next link from a
   * response is read only after it passes; without this hook it is refused.
   */
  resolveUrl?: (href: string) => URL;
  /**
   * The paginator for an op outside a catalog group (a group's own
   * paginator wins). Undefined for an op that does not page.
   */
  paginatorFor?: (op: CatalogOp) => Paginator | undefined;
  /**
   * What executeOp does with a paginator's reading. `"kit"` (the
   * default) writes `nextCursor`, `hint`, `partial` and
   * `total` onto the shaped envelope. `"untouched"` returns the shaper's
   * envelope as it shaped it, for a server with its own paging envelope. The
   * paginator still reads every page either way, so a next link is still
   * checked by the origin guard, and collectOpPages still follows it.
   */
  pagingEnvelope?: "kit" | "untouched";
  /**
   * The site context bound to this caller. An op whose path (or
   * group base path) names `{<pathParam>}` gets the caller's chosen site;
   * the key and the path parameter are protected and never reach the query.
   */
  site?: SiteBinding;
  /**
   * The server's own scope check, run on the call's args (site key
   * and aliases included, as the caller gave them) before the site is chosen.
   * A throw refuses the call before any token is read or request is sent, so
   * a vendor's scope rules (Procore's company and project ids must agree)
   * apply first. Optional; without it nothing runs here.
   */
  checkScope?: (op: CatalogOp, args: Readonly<Record<string, string>>) => void | Promise<void>;
  /** Tool names for error hints. */
  naming: { prefix: string };
}

export function interpolatePath(
  op: CatalogOp,
  args: Record<string, string>,
  hooks: Pick<ExecuteHooks, "normalizeId" | "naming">,
  template: string = op.path,
): { url: string; used: Set<string> } {
  const used = new Set<string>();
  const url = template.replace(PATH_PARAM, (_, name: string) => {
    const value = args[name];
    if (value === undefined || value === "") {
      throw new McpKitError(
        `Missing path parameter "${name}" for ${template}.`,
        `Pass it in args (or as a top-level field). Check ${hooks.naming.prefix}_describe_endpoint.`,
      );
    }
    const normalized = hooks.normalizeId ? hooks.normalizeId(name, value, op) : value;
    // encodeURIComponent leaves "." untouched, and the WHATWG URL parser then
    // resolves dot segments — so a value of ".." pops a path segment and
    // silently retargets the request at a different endpoint.
    if (normalized === "" || /^\.+$/.test(normalized)) {
      throw new McpKitError(
        `Path parameter "${name}" has an invalid value.`,
        "Pass a real id. Dot-only values would change which endpoint is called.",
      );
    }
    used.add(name);
    return encodeURIComponent(normalized);
  });
  return { url, used };
}

/** Flattens primitives; protected context must agree before nested args win. */
export function collectArgs(
  raw: Record<string, unknown>,
  nested?: Record<string, unknown>,
  protectedContextKeys?: ReadonlySet<string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  const take = (source: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(source)) {
      if (protectedContextKeys?.has(key) && value !== undefined) {
        const valid =
          (typeof value === "string" && value !== "") ||
          (typeof value === "number" && Number.isFinite(value)) ||
          typeof value === "boolean";
        if (!valid || (Object.hasOwn(out, key) && out[key] !== String(value))) {
          // Scope values can contain private identifiers. Name only the key.
          throw new McpKitError(
            `Invalid or conflicting protected context "${key}".`,
            "Supply one consistent non-empty scalar value for this context key.",
          );
        }
      }
      if (key === "args" || value === undefined || value === null) continue;
      if (typeof value === "object") continue;
      out[key] = String(value);
    }
  };
  take(raw);
  if (nested) take(nested);
  return out;
}

export interface ExecuteOptions {
  /**
   * Shape a single-record read (see {@link isDetailRead})
   * as a full record (no text cut, relaxed depth, 32 KB budget) rather than
   * the ordinary compaction. Ignored for any other endpoint. Takes precedence over a vendor
   * shapePayload hook — detail semantics are the kit's, so every consumer's
   * record view behaves identically.
   */
  detail?: boolean;
  /**
   * Dot-paths to keep on each shaped row (or on the
   * record of a detail read). Everything else is dropped before the size
   * budget is applied, so a typed caller's rows are small enough to arrive in
   * one answer. The kit's shaping applies them before the depth
   * limits, so a named deep path arrives whole rather than as a placeholder.
   */
  fields?: readonly string[];
  /**
   * The response budget in bytes, in place of the 8 KB
   * model default. Clamped to [MIN_BUDGET_BYTES, MAX_BUDGET_BYTES]. It rides on
   * the envelope under {@link BUDGET_LIMIT}, which `wrapHandler` reads.
   */
  budgetBytes?: number;
}

function finish(result: unknown, opts: ExecuteOptions): unknown {
  if (!isEnvelope(result)) return result;
  let env = result;
  if (opts.fields !== undefined && opts.fields.length > 0) env = projectEnvelope(env, opts.fields);
  if (opts.budgetBytes !== undefined) {
    env = { ...env, [BUDGET_LIMIT]: clampBudget(opts.budgetBytes) } as typeof env;
  }
  return env;
}

/**
 * A single-record read, which is the only kind `detail` applies to. An op
 * declares it with `returnsRecord`, which also covers POST reads
 * and ids that do not end in `.get`; a write never qualifies. Undeclared ops
 * keep the convention: a GET whose id ends in `.get`.
 */
export function isDetailRead(op: CatalogOp): boolean {
  if (op.returnsRecord !== undefined) return op.returnsRecord && !op.writes;
  return op.method === "GET" && op.id.endsWith(".get");
}

/**
 * Whether a request for this op carries a body. GET never does. DELETE does
 * only when the op declares a body parameter (Jira's
 * DELETE /rest/api/3/webhook takes `{ webhookIds }`); otherwise a stray body
 * is dropped, as before.
 */
export function sendsBody(op: CatalogOp): boolean {
  if (op.method === "GET") return false;
  if (op.method === "DELETE") return op.params.some((param) => param.in === "body");
  return true;
}

/** The keys protected for this call: the hooks' own, plus the site's. */
function protectedKeysOf(hooks: ExecuteHooks): ReadonlySet<string> | undefined {
  if (!hooks.site) return hooks.protectedContextKeys;
  return new Set([...(hooks.protectedContextKeys ?? []), hooks.site.key, hooks.site.pathParam]);
}

function joinPath(base: string | undefined, path: string): string {
  if (base === undefined || base === "") return path;
  let end = base.length;
  while (end > 0 && base[end - 1] === "/") end -= 1;
  return base.slice(0, end) + (path.startsWith("/") ? path : `/${path}`);
}

interface PreparedRequest {
  url: string;
  query: Record<string, string | undefined>;
  headers: Record<string, string>;
  body: unknown;
  paginator: Paginator | undefined;
}

/** Everything executeOp does before the request: site, path, query, headers. */
async function prepareRequest(
  op: CatalogOp,
  args: Record<string, string>,
  hooks: ExecuteHooks,
  body: unknown,
): Promise<PreparedRequest> {
  const protectedKeys = protectedKeysOf(hooks);
  if (protectedKeys) args = collectArgs(args, undefined, protectedKeys);
  const group = catalogGroupOf(op);
  if (!group) {
    const owner = groupedOriginalOf(op);
    if (owner !== undefined) {
      throw new McpKitError(
        `${op.id} belongs to catalog group "${owner}" but was run from its original object, not the grouped catalog's copy, so the base path would be dropped.`,
        "Execute the op the grouped catalog holds (catalog.byId), not the array it was built from.",
      );
    }
  }
  const site = hooks.site;
  // Fail closed: a group base path's placeholders (the site) are filled only
  // from a verified site, never from the caller's own arguments.
  if (group?.basePath) {
    for (const [, name] of group.basePath.matchAll(PATH_PARAM)) {
      if (!site || name !== site.pathParam) {
        throw new McpKitError(
          `Catalog group "${group.name}" names {${name}} in its base path, but no verified site is bound to this call.`,
          "Bind the caller's site in the execute hooks (createKitServer({ site }) does this).",
        );
      }
    }
  }
  const template = joinPath(group?.basePath, op.path);
  if (hooks.checkScope) await hooks.checkScope(op, { ...args });
  let siteHeader: { name: string; value: string } | undefined;
  if (site) {
    const { key, pathParam } = site;
    // Aliases are other spellings of the key, read after it.
    const siteKeys = [key, pathParam, ...(site.aliases ?? [])];
    const supplied = siteKeys
      .map((name) => args[name])
      .filter((v): v is string => v !== undefined && v !== "");
    args = { ...args };
    for (const name of siteKeys) delete args[name];
    const inPath = template.includes(`{${pathParam}}`);
    // A header placement selects its own ops; one choice serves both.
    let inHeader = site.header !== undefined && (site.header.when?.(op) ?? true);
    // An optional header is left out when nothing names a site.
    if (inHeader && !inPath && site.header?.optional === true && supplied.length === 0) {
      inHeader = false;
    }
    if (inPath || inHeader) {
      const chosen = await site.choose(supplied, hooks.naming.prefix);
      if (inPath) args[pathParam] = chosen.id;
      if (inHeader) siteHeader = { name: site.header!.name, value: chosen.id };
    }
  }
  const { url, used } = interpolatePath(op, args, hooks, template);
  const scopeKeys = hooks.scopeKeys ?? new Set<string>();
  const reserved = new Set([...BASE_RESERVED, ...(hooks.reservedKeys ?? [])]);
  if (site) {
    reserved.add(site.key);
    reserved.add(site.pathParam);
    for (const alias of site.aliases ?? []) reserved.add(alias);
  }

  const query: Record<string, string | undefined> = {};
  for (const param of op.params) {
    if (param.in === "query" && args[param.name] !== undefined && !used.has(param.name)) {
      query[param.name] = args[param.name];
    }
  }
  const declared = new Set(op.params.map((param) => param.name));
  // Pass through extra query keys the model stuffed into args (filters etc.) —
  // this is what keeps one-off filters from ever needing a new tool.
  for (const [key, value] of Object.entries(args)) {
    if (used.has(key) || reserved.has(key)) continue;
    if (scopeKeys.has(key) && !declared.has(key)) continue;
    if (query[key] === undefined) query[key] = value;
  }

  let headers = hooks.headersFor ? hooks.headersFor(op, args) : {};
  if (siteHeader) {
    // The verified site is the only copy sent: drop any other spelling of it.
    const lower = siteHeader.name.toLowerCase();
    headers = Object.fromEntries(
      Object.entries(headers).filter(([name]) => name.toLowerCase() !== lower),
    );
    headers[siteHeader.name] = siteHeader.value;
  }
  return {
    url,
    query,
    headers,
    body: sendsBody(op) ? body : undefined,
    paginator: groupPaginatorFor(op) ?? hooks.paginatorFor?.(op),
  };
}

/** Resolves a response link against the request URL, through the origin guard. */
function linkResolver(hooks: ExecuteHooks, url: string): ((href: string) => URL) | undefined {
  const guard = hooks.resolveUrl;
  if (!guard) return undefined;
  return (href) => guard(new URL(href, guard(url)).href);
}

async function send(
  op: CatalogOp,
  prepared: PreparedRequest,
  hooks: ExecuteHooks,
  page: PageRequest,
  signal?: AbortSignal,
): Promise<{ data: unknown; headers?: Headers | undefined }> {
  const opts = {
    method: op.method,
    query: page.query,
    headers: prepared.headers,
    body: page.body,
  };
  if (prepared.paginator && hooks.requestWithResponse) {
    return hooks.requestWithResponse(prepared.url, signal ? { ...opts, signal } : opts);
  }
  return { data: await hooks.request(prepared.url, opts) };
}

/** Puts a paginator's reading on the shaped envelope; the paginator is authoritative. */
function withPaging(result: unknown, reading: PageReading, paginator: Paginator, op: CatalogOp) {
  if (!isEnvelope(result)) return result;
  const env = { ...result };
  if (reading.cursor === undefined && reading.done) {
    // The paginator proved this the last page.
    delete env.nextCursor;
  } else if (reading.cursor === undefined) {
    // More may exist but the paginator found no cursor (a next link without
    // one, rows it could not find). Keep the shaper's cursor if it had one;
    // otherwise say the page is partial rather than let it read as the last.
    if (env.nextCursor === undefined) {
      env.partial = true;
      const note = "More results exist upstream, but the response gave no cursor to continue from.";
      env.hint = env.hint === undefined ? note : `${env.hint} ${note}`;
    }
  } else {
    env.nextCursor = reading.cursor;
    if (env.hint === undefined) {
      const where = paginator.in === "body" || op.method !== "GET" ? "in body" : "in args";
      env.hint = `More results: pass nextCursor as ${paginator.cursorParam} ${where}.`;
    }
  }
  if (env.total === undefined && reading.total !== undefined && Array.isArray(env.data)) {
    env.total = reading.total;
  }
  return env;
}

export async function executeOp(
  op: CatalogOp,
  args: Record<string, string>,
  hooks: ExecuteHooks,
  body?: unknown,
  opts: ExecuteOptions = {},
): Promise<unknown> {
  const prepared = await prepareRequest(op, args, hooks, body);
  const request: PageRequest = { query: prepared.query, body: prepared.body };
  const response = await send(op, prepared, hooks, request);
  const payload = response.data;
  // Read the paging before shaping: a next link is checked by the origin
  // guard here, and a refused link fails the call.
  const reading = prepared.paginator?.read({
    data: payload,
    headers: response.headers,
    request,
    resolveLink: linkResolver(hooks, prepared.url),
  });

  const pageRaw = args["page[number]"] ?? args.page;
  const page = pageRaw !== undefined ? Number.parseInt(pageRaw, 10) || 0 : 0;
  // Only set when asked for, so a hook sees the same hints as before otherwise.
  const hints: CursorHints =
    opts.fields !== undefined && opts.fields.length > 0 ? { page, fields: opts.fields } : { page };
  let shaped: unknown;
  const shaper = catalogGroupOf(op)?.shapePayload ?? hooks.shapePayload;
  if (opts.detail === true && isDetailRead(op)) shaped = compactDetail(payload, hints);
  else if (shaper) shaped = shaper(payload, hints, op);
  else shaped = compactUnknown(payload, hints);
  if (prepared.paginator && reading && hooks.pagingEnvelope !== "untouched") {
    shaped = withPaging(shaped, reading, prepared.paginator, op);
  }
  return finish(shaped, opts);
}

/**
 * Every page of a list op, followed with its paginator and bounded
 * by collectPages' budget. The rows come back raw (unshaped), one array for
 * the whole collection, with collectPages' completeness. Refuses an op with
 * no paginator.
 */
export async function collectOpPages(
  op: CatalogOp,
  args: Record<string, string>,
  hooks: ExecuteHooks,
  budget: PageBudget,
  body?: unknown,
): Promise<PageCollection<unknown>> {
  const prepared = await prepareRequest(op, args, hooks, body);
  const paginator = prepared.paginator;
  if (!paginator) {
    throw new McpKitError(`${op.id} has no paginator, so its pages cannot be followed.`);
  }
  const resolveLink = linkResolver(hooks, prepared.url);
  const fetchPage = pageFetcher(
    paginator,
    { query: prepared.query, body: prepared.body },
    async (request, signal) => ({
      ...(await send(op, prepared, hooks, request, signal)),
      resolveLink,
    }),
  );
  return collectPages(fetchPage, budget);
}

/**
 * Execute hooks' request side from a VendorClient: `request`,
 * `requestWithResponse` and the client's origin guard as `resolveUrl`.
 * Spread it and add the vendor's naming, shaper and the rest.
 */
export function clientRequestHooks(
  client: VendorClient,
): Pick<ExecuteHooks, "request" | "requestWithResponse" | "resolveUrl"> {
  return {
    request: (url, o) =>
      client.request(url, { method: o.method, query: o.query, headers: o.headers, body: o.body }),
    requestWithResponse: (url, o) =>
      client.requestWithResponse(url, {
        method: o.method,
        query: o.query,
        headers: o.headers,
        body: o.body,
        ...(o.signal ? { signal: o.signal } : {}),
      }),
    resolveUrl: (href) => client.url(href),
  };
}

export async function executeById(
  index: CatalogIndex,
  endpointId: string,
  rawArgs: Record<string, unknown>,
  hooks: ExecuteHooks,
  body?: unknown,
  opts: ExecuteOptions = {},
): Promise<unknown> {
  const op = index.byId.get(endpointId);
  if (!op) {
    throw new McpKitError(
      `Unknown endpoint_id "${endpointId}".`,
      `Call ${hooks.naming.prefix}_list_endpoints to browse the catalog — endpoint ids are a closed world.`,
    );
  }
  const nested =
    rawArgs.args && typeof rawArgs.args === "object" && !Array.isArray(rawArgs.args)
      ? (rawArgs.args as Record<string, unknown>)
      : undefined;
  return executeOp(op, collectArgs(rawArgs, nested, protectedKeysOf(hooks)), hooks, body, opts);
}
