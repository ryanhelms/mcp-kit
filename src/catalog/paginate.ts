import type { ResultPage } from "../client/coverage.js";
import { McpKitError } from "../util/errors.js";

/*
 * Paginators: one interface for the ways a vendor says "there is
 * another page", read by both executeOp (to put the next cursor on the
 * envelope) and collectPages (to follow it). Five are built in:
 *
 * - offset:      `startAt`/`maxResults` style; the next offset is start + rows.
 * - token:       an opaque `nextPageToken` in the body (Jira's /search/jql).
 * - link-header: a `Link: <…>; rel="next"` header (Confluence v2).
 * - links-next:  `_links.next` in the body (Confluence v1 CQL search).
 * - header-count: page numbers, with `Total`/`Per-Page` headers (Procore).
 *
 * The cursor a paginator hands out is always a value for ONE named parameter
 * of the same endpoint, never a URL. A next link is reduced to its cursor
 * parameter, so neither the model nor collectPages ever sends a request to a
 * path the vendor's response chose: the closed-world catalog still decides
 * the endpoint. Before a link is read at all it is resolved through the
 * vendor client's origin guard (`resolveLink`); a link to another origin is
 * refused with the guard's error, and with no guard a link is not trusted.
 */

/** What a paginator may change about the next request. */
export interface PageRequest {
  query: Record<string, string | undefined>;
  body?: unknown;
}

/** One answered page, as a paginator reads it. */
export interface PageInput {
  data: unknown;
  /** The response headers, when the request hook returned them. */
  headers?: Headers | undefined;
  /** The request this page answered (for the offset it started at). */
  request: PageRequest;
  /**
   * Resolves a link from the response against the request URL and passes it
   * through the vendor client's origin guard; throws for any other origin.
   * Absent when the hooks supply no guard, and then a link is refused.
   */
  resolveLink?: ((href: string) => URL) | undefined;
}

export interface PageReading {
  /** The page's rows, for collectPages. Undefined when they could not be found. */
  items: unknown[] | undefined;
  /** The value to send back as `cursorParam` for the next page. */
  cursor?: string | undefined;
  total?: number | undefined;
  /** True only when the response proves this was the last page. */
  done: boolean;
}

export interface Paginator {
  /** "offset", "token", "link-header", "links-next", or a vendor's own. */
  readonly kind: string;
  /** The parameter that takes the cursor back. */
  readonly cursorParam: string;
  /** Where that parameter goes: the query, or the JSON body of a POST read. */
  readonly in: "query" | "body";
  read(page: PageInput): PageReading;
  /** The request for the page after `cursor`. Never mutates `request`. */
  apply(request: PageRequest, cursor: string): PageRequest;
}

/** Where the rows are: a top-level key, a function, or (default) found by shape. */
export type ItemsLocator = string | ((data: unknown) => unknown[] | undefined);

const ROW_KEYS = ["values", "results", "issues", "data", "items"];

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function itemsOf(data: unknown, locator?: ItemsLocator): unknown[] | undefined {
  if (typeof locator === "function") return locator(data);
  if (Array.isArray(data)) return locator === undefined ? data : undefined;
  if (!isObject(data)) return undefined;
  if (locator !== undefined) {
    const rows = data[locator];
    return Array.isArray(rows) ? rows : undefined;
  }
  for (const key of ROW_KEYS) {
    const rows = data[key];
    if (Array.isArray(rows)) return rows;
  }
  return undefined;
}

const finite = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

function setParam(
  request: PageRequest,
  where: "query" | "body",
  values: Record<string, string | number>,
): PageRequest {
  if (where === "query") {
    const query = { ...request.query };
    for (const [k, v] of Object.entries(values)) query[k] = String(v);
    return { ...request, query };
  }
  const body = isObject(request.body) ? { ...request.body } : {};
  Object.assign(body, values);
  return { ...request, body };
}

function requested(
  request: PageRequest,
  where: "query" | "body",
  name: string,
): string | undefined {
  if (where === "query") return request.query[name];
  const value = isObject(request.body) ? request.body[name] : undefined;
  return value === undefined || value === null ? undefined : String(value);
}

export interface OffsetPaginatorOptions {
  /** Default `startAt` (Atlassian). */
  offsetParam?: string;
  /** The page-size parameter, read to tell a full page from the last one. Default `maxResults`. */
  limitParam?: string;
  /** The vendor's default page size, used when the request set none. */
  pageSize?: number;
  items?: ItemsLocator;
  /** Response fields. Defaults `startAt`, `total`, `isLast`. */
  offsetField?: string;
  totalField?: string;
  isLastField?: string;
  in?: "query" | "body";
}

export function offsetPaginator(opts: OffsetPaginatorOptions = {}): Paginator {
  const offsetParam = opts.offsetParam ?? "startAt";
  const limitParam = opts.limitParam ?? "maxResults";
  const where = opts.in ?? "query";
  return {
    kind: "offset",
    cursorParam: offsetParam,
    in: where,
    read({ data, request }) {
      const items = itemsOf(data, opts.items);
      const body = isObject(data) ? data : {};
      const sent = Number.parseInt(requested(request, where, offsetParam) ?? "", 10);
      const start =
        finite(body[opts.offsetField ?? "startAt"]) ?? (Number.isFinite(sent) ? sent : 0);
      const total = finite(body[opts.totalField ?? "total"]);
      const isLast = body[opts.isLastField ?? "isLast"];
      if (items === undefined) return { items, total, done: false };
      const next = start + items.length;
      let more: boolean;
      if (isLast === true || items.length === 0) more = false;
      else if (isLast === false) more = true;
      else if (total !== undefined) more = next < total;
      else {
        const limit =
          Number.parseInt(requested(request, where, limitParam) ?? "", 10) || opts.pageSize;
        // No total and no isLast: a short page is the last one; a full one may not be.
        more = limit === undefined ? true : items.length >= limit;
      }
      return more
        ? { items, cursor: String(next), total, done: false }
        : { items, total, done: true };
    },
    apply(request, cursor) {
      const n = Number.parseInt(cursor, 10);
      if (!Number.isSafeInteger(n) || n < 0 || String(n) !== cursor) {
        throw new McpKitError(
          `Invalid ${offsetParam} cursor.`,
          "Pass the previous nextCursor unchanged.",
        );
      }
      return setParam(request, where, { [offsetParam]: where === "body" ? n : cursor });
    },
  };
}

export interface TokenPaginatorOptions {
  /** The request parameter. Default `nextPageToken`. */
  tokenParam?: string;
  /** The response field holding the next token. Default the same name. */
  tokenField?: string;
  /** The response field that marks the last page. Default `isLast`. */
  isLastField?: string;
  items?: ItemsLocator;
  in?: "query" | "body";
}

export function tokenPaginator(opts: TokenPaginatorOptions = {}): Paginator {
  const tokenParam = opts.tokenParam ?? "nextPageToken";
  const tokenField = opts.tokenField ?? tokenParam;
  const where = opts.in ?? "query";
  return {
    kind: "token",
    cursorParam: tokenParam,
    in: where,
    read({ data }) {
      const items = itemsOf(data, opts.items);
      const body = isObject(data) ? data : {};
      const token = body[tokenField];
      const total = finite(body.total);
      if (
        body[opts.isLastField ?? "isLast"] !== true &&
        typeof token === "string" &&
        token !== ""
      ) {
        return { items, cursor: token, total, done: false };
      }
      return { items, total, done: items !== undefined };
    },
    apply(request, cursor) {
      return setParam(request, where, { [tokenParam]: cursor });
    },
  };
}

/** Every `<url>; rel="…"` entry of a Link header, by rel. A rel list names each. */
export function parseLinkHeader(header: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  // Bounded, linear scan: split on commas outside <…>.
  for (const part of header.slice(0, 8192).split(/,(?=\s*<)/)) {
    const open = part.indexOf("<");
    const close = part.indexOf(">", open + 1);
    if (open < 0 || close < 0) continue;
    const url = part.slice(open + 1, close).trim();
    const rel = /;\s*rel\s*=\s*"?([^";]+)"?/i.exec(part.slice(close + 1))?.[1];
    if (!rel) continue;
    for (const name of rel.trim().split(/\s+/)) {
      const key = name.toLowerCase();
      if (!(key in out)) out[key] = url;
    }
  }
  return out;
}

export interface LinkPaginatorOptions {
  /** The query parameter of the next link that carries the cursor. Default `cursor`. */
  cursorParam?: string;
  /** Fixed parameters to send with the cursor, e.g. Confluence v1's `{ next: "true" }`. */
  carry?: Record<string, string>;
  items?: ItemsLocator;
}

function cursorFromLink(
  href: string,
  resolveLink: PageInput["resolveLink"],
  cursorParam: string,
): string | undefined {
  if (!resolveLink) {
    throw new McpKitError(
      "Refusing to read a next link: the request hooks supply no origin guard.",
      "Pass resolveUrl in the execute hooks (clientRequestHooks does) so a link is checked first.",
    );
  }
  // The guard throws for any origin but the vendor's own.
  const url = resolveLink(href);
  const cursor = url.searchParams.get(cursorParam);
  return cursor === null || cursor === "" ? undefined : cursor;
}

function linkPaginator(
  kind: string,
  opts: LinkPaginatorOptions,
  nextOf: (page: PageInput) => string | undefined,
): Paginator {
  const cursorParam = opts.cursorParam ?? "cursor";
  return {
    kind,
    cursorParam,
    in: "query",
    read(page) {
      const items = itemsOf(page.data, opts.items);
      const next = nextOf(page);
      if (next === undefined || next === "") return { items, done: items !== undefined };
      const cursor = cursorFromLink(next, page.resolveLink, cursorParam);
      // A next link with no cursor: there is more, but no way to ask for it.
      return cursor === undefined ? { items, done: false } : { items, cursor, done: false };
    },
    apply(request, cursor) {
      return setParam(request, "query", { ...opts.carry, [cursorParam]: cursor });
    },
  };
}

/** The `rel="next"` link of the response's Link header (Confluence v2). */
export function linkHeaderPaginator(opts: LinkPaginatorOptions = {}): Paginator {
  return linkPaginator("link-header", opts, ({ headers }) =>
    headers ? parseLinkHeader(headers.get("link")).next : undefined,
  );
}

/** `_links.next` in the body (Confluence v1, and v2's body copy of the Link header). */
export function linksNextPaginator(opts: LinkPaginatorOptions = {}): Paginator {
  return linkPaginator("links-next", opts, ({ data }) => {
    const links = isObject(data) ? data._links : undefined;
    const next = isObject(links) ? links.next : undefined;
    return typeof next === "string" ? next : undefined;
  });
}

export interface HeaderCountOptions {
  /** The page-number query parameter. Default `page`. */
  pageParam?: string;
  /** The page-size query parameter. Default `per_page`. */
  perPageParam?: string;
  /** The response header with the collection's size. Default `Total`. */
  totalHeader?: string;
  /** The response header with the page size the vendor used. Default `Per-Page`. */
  perPageHeader?: string;
  /** The number of the first page. Default 1. */
  firstPage?: number;
}

export interface HeaderCountPaginatorOptions extends HeaderCountOptions {
  /** Where the rows are. Default: the body is the array. */
  items?: ItemsLocator;
}

/** What {@link headerCountPageInfo} proves about one page. */
export interface HeaderCountPageInfo {
  page: number;
  perPage?: number;
  total?: number;
  returned: number;
  /** "terminal" only when the headers prove it; "unknown" when they prove nothing. */
  state: "more" | "terminal" | "unknown";
  nextPage?: number;
}

function headerInteger(value: string | undefined | null, minimum: number): number | undefined {
  if (value == null || !/^(0|[1-9][0-9]*)$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum ? parsed : undefined;
}

/**
 * What a page-numbered
 * response's `Total` and `Per-Page` headers prove. A missing Total is never
 * replaced by this page's size, a later page's length is never compared with
 * the total alone, and anything malformed, contradictory or empty before the
 * total proves nothing ("unknown"). A `rel="next"` Link is honoured as "more"
 * but its URL is never read: the next page is always this page plus one.
 */
export function headerCountPageInfo(
  headers: Headers,
  query: Record<string, string | undefined>,
  returned: number,
  opts: HeaderCountOptions = {},
): HeaderCountPageInfo {
  const pageParam = opts.pageParam ?? "page";
  const perPageParam = opts.perPageParam ?? "per_page";
  const totalHeader = opts.totalHeader ?? "Total";
  const perPageHeader = opts.perPageHeader ?? "Per-Page";
  const first = opts.firstPage ?? 1;
  const page = headerInteger(query[pageParam], first) ?? first;
  const perPage =
    headerInteger(headers.get(perPageHeader), 1) ?? headerInteger(query[perPageParam], 1);
  const total = headerInteger(headers.get(totalHeader), 0);
  const next = /(?:^|;)\s*rel\s*=\s*(?:"[^"]*\bnext\b[^"]*"|next)(?:\s*[,;]|\s*$)/i.test(
    headers.get("Link") ?? "",
  );
  const info: HeaderCountPageInfo = { page, returned, state: "unknown" };
  if (
    (query[pageParam] !== undefined && headerInteger(query[pageParam], first) === undefined) ||
    (query[perPageParam] !== undefined && headerInteger(query[perPageParam], 1) === undefined) ||
    (headers.has(perPageHeader) && headerInteger(headers.get(perPageHeader), 1) === undefined) ||
    (headers.has(totalHeader) && total === undefined)
  )
    return info;
  if (perPage !== undefined) info.perPage = perPage;
  if (total !== undefined && total >= returned) info.total = total;
  if (perPage !== undefined && returned > perPage) return info;
  const offset = page === first ? 0 : perPage === undefined ? undefined : (page - first) * perPage;
  if (total !== undefined && offset !== undefined && Number.isSafeInteger(offset)) {
    const end = offset + returned;
    if (end > total || (returned === 0 && total > 0) || (next && end === total)) return info;
    if (end === total) return { ...info, state: "terminal" };
    if (returned > 0 && Number.isSafeInteger(page + 1)) {
      return { ...info, state: "more", nextPage: page + 1 };
    }
    return info;
  }
  if (next && returned > 0 && Number.isSafeInteger(page + 1)) {
    return { ...info, state: "more", nextPage: page + 1 };
  }
  return info;
}

/**
 * A paginator for page-numbered lists whose response headers carry
 * the count (Procore: `Total`, `Per-Page`). The cursor is the next page
 * number, sent back as `pageParam` in the query. See
 * {@link headerCountPageInfo} for what counts as proof of the last page.
 */
export function headerCountPaginator(opts: HeaderCountPaginatorOptions = {}): Paginator {
  const pageParam = opts.pageParam ?? "page";
  const first = opts.firstPage ?? 1;
  return {
    kind: "header-count",
    cursorParam: pageParam,
    in: "query",
    read({ data, headers, request }) {
      const items = itemsOf(data, opts.items);
      if (items === undefined) return { items, done: false };
      const info = headerCountPageInfo(headers ?? new Headers(), request.query, items.length, opts);
      if (info.state === "terminal") return { items, total: info.total, done: true };
      if (info.state === "more" && info.nextPage !== undefined) {
        return { items, cursor: String(info.nextPage), total: info.total, done: false };
      }
      return { items, total: info.total, done: false };
    },
    apply(request, cursor) {
      const n = Number.parseInt(cursor, 10);
      if (!Number.isSafeInteger(n) || n < first || String(n) !== cursor) {
        throw new McpKitError(
          `Invalid ${pageParam} cursor.`,
          "Pass the previous nextCursor unchanged.",
        );
      }
      return setParam(request, "query", { [pageParam]: cursor });
    },
  };
}

/** What a page fetch for {@link pageFetcher} returns. */
export interface FetchedPage {
  data: unknown;
  headers?: Headers | undefined;
  resolveLink?: ((href: string) => URL) | undefined;
}

/**
 * A `fetchPage` for collectPages, driven by a paginator: the first call sends
 * `base`, each later one `paginator.apply(base, cursor)`. A page counts as
 * complete only when the paginator proves it.
 */
export function pageFetcher<T = unknown>(
  paginator: Paginator,
  base: PageRequest,
  fetchOne: (request: PageRequest, signal: AbortSignal) => Promise<FetchedPage>,
): (input: { cursor?: string; limit: number; signal: AbortSignal }) => Promise<ResultPage<T>> {
  return async ({ cursor, signal }) => {
    const request = cursor === undefined ? base : paginator.apply(base, cursor);
    const page = await fetchOne(request, signal);
    const reading = paginator.read({
      data: page.data,
      headers: page.headers,
      request,
      resolveLink: page.resolveLink,
    });
    if (reading.items === undefined) {
      throw new McpKitError(`The ${paginator.kind} paginator found no rows in the response.`);
    }
    return {
      items: reading.items as T[],
      state: reading.cursor !== undefined ? "more" : reading.done ? "complete" : "more",
      ...(reading.cursor === undefined ? {} : { nextCursor: reading.cursor }),
      ...(reading.total === undefined ? {} : { total: reading.total }),
    };
  };
}
