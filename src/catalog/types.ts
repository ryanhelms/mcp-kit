export type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
/**
 * Where a parameter travels. "body" names a top-level field of the JSON body
 * that a read with a body (writes:false, method not GET, e.g. a POST search)
 * or a write takes. It documents the field for describe_endpoint; the caller
 * passes it inside `body`, never in `args`, which become query parameters.
 */
export type ParamLocation = "path" | "query" | "body";
export type ParamType = "string" | "number" | "boolean";

export interface CatalogParam {
  name: string;
  in: ParamLocation;
  required: boolean;
  type: ParamType;
  describe: string;
}

/**
 * One operation in a vendor's closed-world catalog. The fields every vendor
 * shares live here; what used to be forma's `idForm`/`regionHeader` and
 * procore's `companyHeader` goes in `ext`, which the vendor's execute hooks
 * (normalizeId, headersFor) read back. The kit never interprets `ext`.
 */
export interface CatalogOp {
  /** Stable slug, e.g. "issues.list". Closed world — unknown ids are rejected. */
  id: string;
  group: string;
  title: string;
  description: string;
  method: HttpMethod;
  /** Path template with `{param}` placeholders; version pins live here. */
  path: string;
  /**
   * Whether the op changes vendor state. This, not the method, decides the
   * tool: writes:false runs through <prefix>_call, _solve and view_fetch
   * whatever its method (a POST search is a read); writes:true only through
   * the write tools, with writes enabled and the audit first.
   */
  writes: boolean;
  params: CatalogParam[];
  /**
   * Whether this read returns one record, which is what lets
   * `detail: true` apply. Unset keeps the convention that a GET whose id ends
   * in `.get` does; `false` opts such an op out. Ignored on a write.
   */
  returnsRecord?: boolean;
  /** Vendor-specific annotations, read only by the vendor's own hooks. */
  ext?: Record<string, unknown>;
}

export interface CatalogIndex {
  all: CatalogOp[];
  byId: Map<string, CatalogOp>;
  byGroup: Map<string, CatalogOp[]>;
}
