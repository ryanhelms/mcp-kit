import { describe, expect, it, vi } from "vitest";
import {
  buildCatalogIndex,
  executeById,
  executeOp,
  isDetailRead,
  op,
  type CatalogOp,
  type ExecuteHooks,
} from "../src/catalog/index.js";
import { compactUnknown } from "../src/compaction/generic.js";
import { McpKitError } from "../src/util/errors.js";

/**
 * Op-aware shaping, `fields` projection before the depth limits,
 * and `detail` on any read op that declares it returns one record. Notion's
 * pages are the motivating shape: the useful text sits at
 * properties → <name> → title → [rich text] → plain_text, below the list
 * limits (array 2, object 3).
 */

const LONG = "Pour sequence conflicts with the embed schedule on grid C. ".repeat(60).trim();

function notionPage(id: string) {
  return {
    object: "page",
    id,
    properties: {
      Name: {
        id: "title",
        type: "title",
        title: [{ type: "text", plain_text: `Page ${id}`, annotations: { bold: false } }],
      },
      Status: { id: "s", type: "status", status: { name: "Done", color: "green" } },
    },
  };
}

const PAGES = buildCatalogIndex([
  op({ id: "pages.list", group: "pages", title: "Pages", method: "GET", path: "v1/pages" }),
  op({ id: "pages.get", group: "pages", title: "Page", method: "GET", path: "v1/pages/{id}" }),
  // A POST read that returns one record, declared rather than inferred.
  {
    ...op({
      id: "pages.property",
      group: "pages",
      title: "Page property",
      method: "POST",
      path: "v1/pages/{id}/property",
      writes: false,
    }),
    returnsRecord: true,
  },
  // A GET that returns one record but whose id does not end in `.get`.
  {
    ...op({
      id: "pages.retrieve",
      group: "pages",
      title: "Retrieve page",
      method: "GET",
      path: "v1/pages/{id}/retrieve",
    }),
    returnsRecord: true,
  },
  // A `.get` that explicitly says it does not return one record.
  {
    ...op({
      id: "search.get",
      group: "search",
      title: "Search",
      method: "GET",
      path: "v1/search",
    }),
    returnsRecord: false,
  },
  // A write that claims one record is still not a detail read.
  {
    ...op({
      id: "pages.update",
      group: "pages",
      title: "Update page",
      method: "PATCH",
      path: "v1/pages/{id}",
      writes: true,
    }),
    returnsRecord: true,
  },
]);

type RequestMock = ExecuteHooks["request"] & ReturnType<typeof vi.fn>;

function hooks(payload: unknown, extra: Partial<ExecuteHooks> = {}) {
  const request = vi.fn(async (): Promise<unknown> => payload) as unknown as RequestMock;
  return { request, naming: { prefix: "notion" }, ...extra } satisfies ExecuteHooks;
}

function get(index: typeof PAGES, id: string): CatalogOp {
  const found = index.byId.get(id);
  if (!found) throw new Error(`no op ${id}`);
  return found;
}

describe("shapePayload receives the op", () => {
  it("passes the op as a third argument", async () => {
    const shapePayload = vi.fn((payload: unknown) => ({
      data: payload,
      count: 1,
      truncated: false,
    }));
    await executeOp(get(PAGES, "pages.list"), {}, hooks([{ id: 1 }], { shapePayload }));
    expect(shapePayload).toHaveBeenCalledTimes(1);
    const [, hints, opArg] = shapePayload.mock.calls[0] as unknown as [unknown, unknown, CatalogOp];
    expect(hints).toEqual({ page: 0 });
    expect(opArg.id).toBe("pages.list");
  });

  it("keeps an existing two-argument hook working unchanged", async () => {
    const twoArg = (payload: unknown, hints: { page?: number | undefined }) => ({
      data: payload,
      count: 1,
      truncated: false,
      page: hints.page,
    });
    const out = await executeOp(
      get(PAGES, "pages.list"),
      { page: "2" },
      hooks(["x"], { shapePayload: twoArg }),
    );
    expect(out).toEqual({ data: ["x"], count: 1, truncated: false, page: 2 });
  });

  it("gives the hook the requested fields so it can project before its own limits", async () => {
    const shapePayload = vi.fn(compactUnknown);
    await executeOp(
      get(PAGES, "pages.list"),
      {},
      hooks({ results: [notionPage("p1")] }, { shapePayload }),
      undefined,
      {
        fields: ["id", "properties.Name.title.plain_text"],
      },
    );
    const [, hints] = shapePayload.mock.calls[0]!;
    expect(hints?.fields).toEqual(["id", "properties.Name.title.plain_text"]);
  });
});

describe("fields projection runs before the depth limits", () => {
  it("without fields, a deep list path is still a placeholder (unchanged)", async () => {
    const out = (await executeOp(
      get(PAGES, "pages.list"),
      {},
      hooks({ results: [notionPage("p1")] }),
    )) as {
      data: { properties: { Name: { title: unknown } } }[];
    };
    expect(out.data[0]!.properties.Name.title).toMatch(/omitted/);
  });

  it("a projected deep path on a list row survives", async () => {
    const out = (await executeOp(
      get(PAGES, "pages.list"),
      {},
      hooks({ results: [notionPage("p1"), notionPage("p2")] }),
      undefined,
      { fields: ["id", "properties.Name.title.plain_text", "properties.Status.status.name"] },
    )) as { data: unknown[] };
    expect(out.data).toEqual([
      {
        id: "p1",
        properties: {
          Name: { title: [{ plain_text: "Page p1" }] },
          Status: { status: { name: "Done" } },
        },
      },
      {
        id: "p2",
        properties: {
          Name: { title: [{ plain_text: "Page p2" }] },
          Status: { status: { name: "Done" } },
        },
      },
    ]);
  });

  it("a projected deep path survives on a Notion cursor page (shape)", async () => {
    const out = (await executeOp(
      get(PAGES, "pages.list"),
      {},
      hooks({ object: "list", results: [notionPage("p1")], next_cursor: "c2", has_more: true }),
      undefined,
      { fields: ["properties.Name.title.plain_text"] },
    )) as { data: unknown[]; nextCursor?: string };
    expect(out.data).toEqual([{ properties: { Name: { title: [{ plain_text: "Page p1" }] } } }]);
    expect(out.nextCursor).toBe("c2");
  });

  it("a projected deep path on a record survives, with or without detail", async () => {
    const page = { properties: { A: { B: { C: { D: { E: { F: { G: { leaf: "deep" } } } } } } } } };
    for (const detail of [false, true]) {
      const out = (await executeOp(get(PAGES, "pages.get"), { id: "p1" }, hooks(page), undefined, {
        detail,
        fields: ["properties.A.B.C.D.E.F.G.leaf"],
      })) as { data: unknown };
      expect(out.data).toEqual(page);
    }
  });

  it("a single-segment projection shapes exactly as before", async () => {
    const out = (await executeOp(
      get(PAGES, "pages.list"),
      {},
      hooks({ results: [notionPage("p1")] }),
      undefined,
      { fields: ["properties"] },
    )) as { data: { properties: { Name: { title: unknown } } }[] };
    // `properties` is the leaf: below it the ordinary list limits apply.
    expect(out.data[0]!.properties.Name.title).toMatch(/omitted/);
  });

  it("free text on a projected path is still cut on a list", async () => {
    const out = (await executeOp(
      get(PAGES, "pages.list"),
      {},
      hooks({ results: [{ id: 1, body: { text: LONG } }] }),
      undefined,
      { fields: ["body.text"] },
    )) as { data: { body: { text: string } }[] };
    expect(out.data[0]!.body.text.length).toBeLessThan(LONG.length);
  });

  it("paths name keys as the shaped row has them (JSON:API attributes merged up)", async () => {
    const out = (await executeOp(
      get(PAGES, "pages.list"),
      {},
      hooks({
        data: [
          {
            id: "r1",
            type: "items",
            attributes: { spec: { a: { b: { c: [{ d: "kept" }] } } }, other: 1 },
          },
        ],
        links: {},
      }),
      undefined,
      { fields: ["id", "spec.a.b.c.d"] },
    )) as { data: unknown[] };
    expect(out.data).toEqual([{ id: "r1", spec: { a: { b: { c: [{ d: "kept" }] } } } }]);
  });

  it("a vendor hook that ignores fields still gets the after-shaping projection", async () => {
    const shapePayload = (payload: unknown) => ({ data: payload, count: 1, truncated: false });
    const out = (await executeOp(
      get(PAGES, "pages.list"),
      {},
      hooks([{ id: 1, secret: "x" }], { shapePayload }),
      undefined,
      { fields: ["id"] },
    )) as { data: unknown[] };
    expect(out.data).toEqual([{ id: 1 }]);
  });

  it("protected context is still checked before the request when fields are set", async () => {
    const h = hooks({ results: [] }, { protectedContextKeys: new Set(["project_id"]) });
    await expect(
      executeById(
        PAGES,
        "pages.list",
        { project_id: "a", args: { project_id: "b" } },
        h,
        undefined,
        {
          fields: ["id"],
        },
      ),
    ).rejects.toThrow(McpKitError);
    expect(h.request).not.toHaveBeenCalled();
  });
});

describe("detail on any read op that declares one record", () => {
  it("isDetailRead: *.get by convention, returnsRecord by declaration, never a write", () => {
    expect(isDetailRead(get(PAGES, "pages.get"))).toBe(true);
    expect(isDetailRead(get(PAGES, "pages.property"))).toBe(true);
    expect(isDetailRead(get(PAGES, "pages.retrieve"))).toBe(true);
    expect(isDetailRead(get(PAGES, "search.get"))).toBe(false);
    expect(isDetailRead(get(PAGES, "pages.update"))).toBe(false);
    expect(isDetailRead(get(PAGES, "pages.list"))).toBe(false);
  });

  it("detail: true on a declared POST read keeps free text whole", async () => {
    const out = (await executeOp(
      get(PAGES, "pages.property"),
      { id: "p1" },
      hooks({ id: "p1", description: LONG }),
      undefined,
      { detail: true },
    )) as { data: { description: string }; truncated: boolean };
    expect(out.data.description).toBe(LONG);
    expect(out.truncated).toBe(false);
  });

  it("detail: true on an undeclared op is still ignored", async () => {
    const out = (await executeOp(
      get(PAGES, "search.get"),
      {},
      hooks({ id: "p1", description: LONG }),
      undefined,
      { detail: true },
    )) as { data: { description: string } };
    expect(out.data.description.length).toBeLessThan(LONG.length);
  });
});
