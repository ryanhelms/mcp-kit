import type { CatalogOp, CatalogParam, HttpMethod, ParamLocation } from "./types.js";

const PATH_PARAM = /\{([a-z0-9_]+)\}/gi;

export function pathParams(path: string): CatalogParam[] {
  const names = [...path.matchAll(PATH_PARAM)].map((m) => m[1]).filter((n): n is string => !!n);
  return names.map((name) => ({
    name,
    in: "path" as const,
    required: true,
    type: "string" as const,
    describe: `${name.replaceAll("_", " ")} path parameter.`,
  }));
}

export function queryParam(name: string, required = false, describe?: string): CatalogParam {
  return {
    name,
    in: "query",
    required,
    type: "string",
    describe: describe ?? `${name} query filter.`,
  };
}

/** JSON:API-style page[number]/page[limit] paging params. */
export function pageNumberPagingParams(): CatalogParam[] {
  return [
    queryParam("page[number]", false, "0-based page number."),
    queryParam("page[limit]", false, "Page size (keep small; responses are size-budgeted)."),
  ];
}

/** Offset/limit paging params (construction-style APIs). */
export function offsetPagingParams(): CatalogParam[] {
  return [
    queryParam("offset", false, "0-based result offset."),
    queryParam("limit", false, "Page size (keep small; responses are size-budgeted)."),
  ];
}

export interface CursorPagingOptions {
  /** The vendor's cursor param, sent back verbatim. Default `start_cursor` (Notion). */
  cursorParam?: string;
  /** The vendor's page-size param. Default `page_size`. */
  sizeParam?: string;
  /** The vendor's largest page size, stated in the description. */
  max?: number;
  /**
   * Where both params go. Default `query`. A POST read that pages in its JSON
   * body passes `"body"`; the caller then sends both in `body`.
   */
  in?: ParamLocation;
}

/**
 * The description cursorPagingParams gives its cursor param. The
 * view pager's `<prefix>_view_fetch` finds an op's cursor param by it, so
 * the param itself, and what describe_endpoint shows, stay as they were.
 */
export const CURSOR_PARAM_DESCRIPTION =
  "Opaque cursor: pass the previous response's nextCursor unchanged. Omit for the first page.";

/**
 * Opaque-cursor paging params, for APIs that answer
 * `{ results, next_cursor, has_more }`. The envelope's `nextCursor` is the
 * vendor's token, so the caller passes it back as the cursor param unchanged.
 */
export function cursorPagingParams(opts: CursorPagingOptions = {}): CatalogParam[] {
  const where = opts.in ?? "query";
  const cap = opts.max === undefined ? "" : ` at most ${opts.max};`;
  return [
    {
      name: opts.cursorParam ?? "start_cursor",
      in: where,
      required: false,
      type: "string",
      describe: CURSOR_PARAM_DESCRIPTION,
    },
    {
      name: opts.sizeParam ?? "page_size",
      in: where,
      required: false,
      type: "number",
      describe: `Page size,${cap} keep small; responses are size-budgeted.`,
    },
  ];
}

/** Tool names woven into generated descriptions, e.g. `forma_call`. */
export interface CatalogNaming {
  prefix: string;
}

export interface ResourceSpec {
  group: string;
  /** Short name used in ids, e.g. "issues". */
  name: string;
  title: string;
  collection: string;
  /** Create GET :id (default true). */
  item?: boolean;
  create?: boolean;
  update?: boolean;
  destroy?: boolean;
  extraQuery?: string[];
  /** Override the item path if it is not `{collection}/{id}`. */
  itemPath?: string;
  itemIdParam?: string;
  /** Paging params for the list op — use the helpers above, or your own. */
  pagingParams?: CatalogParam[];
  /** Vendor annotations copied onto every generated op. */
  ext?: Record<string, unknown>;
}

export function resource(spec: ResourceSpec, naming: CatalogNaming): CatalogOp[] {
  const ops: CatalogOp[] = [];
  const singular = spec.title.replace(/s$/, "");
  const article = /^[aeiou]/i.test(singular) ? "an" : "a";
  const ext = spec.ext === undefined ? {} : { ext: spec.ext };
  ops.push({
    id: `${spec.name}.list`,
    group: spec.group,
    title: `List ${spec.title}`,
    description: `Lists ${spec.title} (GET ${spec.collection}). Prefer ${naming.prefix}_call with this endpoint_id, or ${naming.prefix}_solve with a matching intent.`,
    method: "GET",
    path: spec.collection,
    writes: false,
    params: [
      ...pathParams(spec.collection),
      ...(spec.extraQuery ?? []).map((q) => queryParam(q)),
      ...(spec.pagingParams ?? offsetPagingParams()),
    ],
    ...ext,
  });

  const itemPath = spec.itemPath ?? `${spec.collection}/{${spec.itemIdParam ?? "id"}}`;
  if (spec.item !== false) {
    ops.push({
      id: `${spec.name}.get`,
      group: spec.group,
      title: `Get ${singular}`,
      description: `Returns one ${singular} (GET ${itemPath}).`,
      method: "GET",
      path: itemPath,
      writes: false,
      params: pathParams(itemPath),
      ...ext,
    });
  }
  if (spec.create) {
    ops.push({
      id: `${spec.name}.create`,
      group: spec.group,
      title: `Create ${singular}`,
      description: `[WRITE] Creates ${article} ${singular} (POST ${spec.collection}). Use ${naming.prefix}_call_write.`,
      method: "POST",
      path: spec.collection,
      writes: true,
      params: pathParams(spec.collection),
      ...ext,
    });
  }
  if (spec.update) {
    ops.push({
      id: `${spec.name}.update`,
      group: spec.group,
      title: `Update ${singular}`,
      description: `[WRITE] Updates ${article} ${singular} (PATCH ${itemPath}). Use ${naming.prefix}_call_write.`,
      method: "PATCH",
      path: itemPath,
      writes: true,
      params: pathParams(itemPath),
      ...ext,
    });
  }
  if (spec.destroy) {
    ops.push({
      id: `${spec.name}.delete`,
      group: spec.group,
      title: `Delete ${singular}`,
      description: `[WRITE] Deletes ${article} ${singular} (DELETE ${itemPath}). Use ${naming.prefix}_call_write with confirm=true.`,
      method: "DELETE",
      path: itemPath,
      writes: true,
      params: pathParams(itemPath),
      ...ext,
    });
  }
  return ops;
}

export function op(partial: {
  id: string;
  group: string;
  title: string;
  description?: string;
  method: HttpMethod;
  path: string;
  writes?: boolean;
  extraQuery?: string[];
  extraParams?: CatalogParam[];
  ext?: Record<string, unknown>;
}): CatalogOp {
  return {
    id: partial.id,
    group: partial.group,
    title: partial.title,
    description: partial.description ?? `${partial.method} ${partial.path}`,
    method: partial.method,
    path: partial.path,
    writes: partial.writes ?? partial.method !== "GET",
    params: [
      ...pathParams(partial.path),
      ...(partial.extraQuery ?? []).map((q) => queryParam(q)),
      ...(partial.extraParams ?? []),
    ],
    ...(partial.ext === undefined ? {} : { ext: partial.ext }),
  };
}
