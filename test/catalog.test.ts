import { describe, expect, it, vi } from "vitest";
import {
  buildCatalogIndex,
  catalogSketch,
  groups,
  cursorPagingParams,
  offsetPagingParams,
  op,
  pageNumberPagingParams,
  resource,
  searchCatalog,
  collectArgs,
  executeById,
  executeOp,
  interpolatePath,
  type ExecuteHooks,
} from "../src/catalog/index.js";
import { McpKitError } from "../src/util/errors.js";

const NAMING = { prefix: "acme" };

function sampleOps() {
  return [
    ...resource(
      {
        group: "issues",
        name: "issues",
        title: "Issues",
        collection: "construction/v1/projects/{project_id}/issues",
        extraQuery: ["filter[status]"],
        pagingParams: offsetPagingParams(),
        create: true,
        ext: { regionHeader: "x-ads-region" },
      },
      NAMING,
    ),
    op({
      id: "md.manifest",
      group: "md",
      title: "Design manifest",
      method: "GET",
      path: "modelderivative/v2/designdata/{urn}/manifest",
    }),
  ];
}

describe("catalog build + engine", () => {
  it("resource() generates list/get/create with [WRITE] markers and the vendor ext", () => {
    const ops = sampleOps();
    const index = buildCatalogIndex(ops);
    expect(index.byId.get("issues.create")?.description).toMatch(/^\[WRITE\]/);
    expect(index.byId.get("issues.create")?.description).toContain("acme_call_write");
    expect(index.byId.get("issues.list")?.description).toContain("acme_call");
    expect(index.byId.get("issues.list")?.ext).toEqual({ regionHeader: "x-ads-region" });
    expect(index.byId.get("issues.list")?.params.map((p) => p.name)).toContain("offset");
  });

  it("pageNumberPagingParams uses the JSON:API spellings", () => {
    expect(pageNumberPagingParams().map((p) => p.name)).toEqual(["page[number]", "page[limit]"]);
  });

  it("cursorPagingParams defaults to start_cursor/page_size in the query", () => {
    const params = cursorPagingParams();
    expect(params.map((p) => [p.name, p.in, p.required, p.type])).toEqual([
      ["start_cursor", "query", false, "string"],
      ["page_size", "query", false, "number"],
    ]);
    expect(params[0]?.describe).toMatch(/nextCursor/);
  });

  it("cursorPagingParams takes the vendor's names, page-size cap and location", () => {
    const params = cursorPagingParams({
      cursorParam: "after",
      sizeParam: "limit",
      max: 100,
      in: "query",
    });
    expect(params.map((p) => p.name)).toEqual(["after", "limit"]);
    expect(params[1]?.describe).toMatch(/at most 100/);
  });

  it("a resource can page by cursor", () => {
    const ops = resource(
      {
        group: "pages",
        name: "pages",
        title: "Pages",
        collection: "v1/pages",
        item: false,
        pagingParams: cursorPagingParams({ max: 100 }),
      },
      NAMING,
    );
    const names = ops.find((o) => o.id === "pages.list")?.params.map((p) => p.name);
    expect(names).toEqual(expect.arrayContaining(["start_cursor", "page_size"]));
    expect(names).not.toContain("offset");
  });

  it("rejects duplicate ids", () => {
    const one = sampleOps();
    expect(() => buildCatalogIndex([...one, ...sampleOps()])).toThrow(/Duplicate catalog id/);
  });

  it("sketch falls back to any read for groups with no .list", () => {
    const index = buildCatalogIndex(sampleOps());
    const sketch = catalogSketch(index);
    const md = sketch.find((s) => s.group === "md");
    expect(md?.examples).toEqual(["md.manifest"]);
    expect(groups(index)).toEqual(["issues", "md"]);
  });

  it("search ranks id matches above haystack matches and respects writes filter", () => {
    const index = buildCatalogIndex(sampleOps());
    const ranked = searchCatalog(index, { query: "issues list" });
    expect(ranked[0]?.op.id).toBe("issues.list");
    const writesOnly = searchCatalog(index, { writes: true });
    expect(writesOnly.map((r) => r.op.id)).toEqual(["issues.create"]);
  });
});

type RequestMock = ExecuteHooks["request"] & ReturnType<typeof vi.fn>;

function hooks(
  request = vi.fn(async (): Promise<unknown> => ({ data: [] })) as unknown as RequestMock,
): ExecuteHooks & { request: RequestMock } {
  return {
    request,
    naming: NAMING,
    scopeKeys: new Set(["project_id", "hub_id"]),
    reservedKeys: new Set(["region"]),
    normalizeId: (name, value) => (name === "project_id" ? value.replace(/^b\./, "") : value),
    headersFor: (_op, args): Record<string, string> => {
      const region = args.region;
      return region !== undefined && region !== "US" ? { "x-ads-region": region } : {};
    },
  };
}

describe("execute", () => {
  it("interpolates and normalizes path params, rejecting dot-only values", () => {
    const index = buildCatalogIndex(sampleOps());
    const issuesList = index.byId.get("issues.list")!;
    const { url } = interpolatePath(issuesList, { project_id: "b.abc" }, hooks());
    expect(url).toBe("construction/v1/projects/abc/issues");
    expect(() => interpolatePath(issuesList, { project_id: ".." }, hooks())).toThrow(
      /invalid value/,
    );
    try {
      interpolatePath(issuesList, {}, hooks());
      expect.unreachable("should have thrown");
    } catch (err) {
      const e = err as McpKitError;
      expect(e.message).toMatch(/Missing path parameter "project_id"/);
      expect(e.hint).toContain("acme_describe_endpoint");
    }
  });

  it("declared query params pass, scope keys and reserved keys never leak, extras pass through", async () => {
    const index = buildCatalogIndex(sampleOps());
    const h = hooks();
    await executeById(
      index,
      "issues.list",
      {
        project_id: "b.abc",
        region: "EMEA",
        "filter[status]": "open",
        custom_extra: "yes",
        goal: "should-never-appear",
      },
      h,
    );
    const [url, opts] = h.request.mock.calls[0]!;
    expect(url).toBe("construction/v1/projects/abc/issues");
    expect(opts.query).toEqual({ "filter[status]": "open", custom_extra: "yes" });
    expect(opts.headers).toEqual({ "x-ads-region": "EMEA" });
  });

  it("nested args win and GET sends no body", async () => {
    const index = buildCatalogIndex(sampleOps());
    const h = hooks();
    await executeById(
      index,
      "issues.list",
      { project_id: "b.abc", args: { "filter[status]": "closed" } },
      h,
      { should: "not-be-sent" },
    );
    const [, opts] = h.request.mock.calls[0]!;
    expect(opts.query["filter[status]"]).toBe("closed");
    expect(opts.body).toBeUndefined();
  });

  it("unknown endpoint ids are a closed world", async () => {
    const index = buildCatalogIndex(sampleOps());
    await expect(executeById(index, "nope.list", {}, hooks())).rejects.toThrow(McpKitError);
  });

  it("shapes through the default compactor with the page hint", async () => {
    const index = buildCatalogIndex(sampleOps());
    const h = hooks(
      vi.fn(async () => ({
        data: [{ id: "1", type: "issue", attributes: { title: "x" } }],
        links: { next: { href: "n" } },
        jsonapi: {},
      })),
    );
    const out = (await executeById(
      index,
      "issues.list",
      { project_id: "b.abc", "page[number]": "2" },
      h,
    )) as { nextCursor?: string };
    expect(out.nextCursor).toBe("3");
  });

  it("collectArgs flattens primitives only", () => {
    expect(collectArgs({ a: 1, b: "x", c: null, d: { nested: true } }, { e: true })).toEqual({
      a: "1",
      b: "x",
      e: "true",
    });
  });

  it("executeOp forwards POST bodies", async () => {
    const index = buildCatalogIndex(sampleOps());
    const h = hooks();
    await executeOp(index.byId.get("issues.create")!, { project_id: "b.abc" }, h, { title: "t" });
    const [, opts] = h.request.mock.calls[0]!;
    expect(opts.method).toBe("POST");
    expect(opts.body).toEqual({ title: "t" });
  });
});

describe("executeOp detail option", () => {
  const LONG = "The pour sequence conflicts with the embed schedule on grid C. ".repeat(60).trim();

  it("detail: true on a *.get keeps free text whole and ignores shapePayload", async () => {
    const index = buildCatalogIndex(sampleOps());
    const h = hooks(
      vi.fn(async (): Promise<unknown> => ({
        id: "i1",
        description: LONG,
      })) as unknown as RequestMock,
    );
    const out = (await executeById(
      index,
      "issues.get",
      { project_id: "b.abc", id: "i1" },
      h,
      undefined,
      { detail: true },
    )) as { data: { description: string }; truncated: boolean };
    expect(out.data.description).toBe(LONG);
    expect(out.truncated).toBe(false);
  });

  it("detail: true on a list endpoint is ignored (ordinary compaction)", async () => {
    const index = buildCatalogIndex(sampleOps());
    const h = hooks(
      vi.fn(async (): Promise<unknown> => ({
        pagination: { limit: 20, offset: 0, totalResults: 1 },
        results: [{ id: "i1", description: LONG }],
      })) as unknown as RequestMock,
    );
    const out = (await executeById(index, "issues.list", { project_id: "b.abc" }, h, undefined, {
      detail: true,
    })) as { data: { description: string }[] };
    expect(out.data[0]!.description.length).toBeLessThan(LONG.length);
  });
});
