import { describe, expect, it } from "vitest";
import { RequestTokenSource } from "../src/auth/tokenSource.js";
import {
  clientRequestHooks,
  collectOpPages,
  executeOp,
  headerCountPageInfo,
  headerCountPaginator,
  op,
  type ExecuteHooks,
  type Paginator,
} from "../src/catalog/index.js";
import { collectPages } from "../src/client/coverage.js";
import { ConnectorFailure } from "../src/client/execution.js";
import { VendorClient } from "../src/client/vendorClient.js";
import { fakeFetch, type FakeFetchCall } from "../src/testing/server.js";

/*
 * Paging gaps real servers hit.
 *
 * - headerCountPaginator / headerCountPageInfo: "more" decided from the
 *   `Total` and `Per-Page` response headers (Procore), not a Link header.
 *   The page-info cases come from a Procore-style server's own tests.
 * - ExecuteHooks.pagingEnvelope "untouched": executeOp leaves the shaper's
 *   envelope as it is, for a server with its own paging envelope.
 * - PageBudget.vendorErrors "original": collectPages rethrows the fetch's own
 *   error instead of an opaque ConnectorFailure.
 */

const BASE = "https://api.example.com";
const json = (value: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), {
    status: 200,
    headers: { "Content-Type": "application/json", ...headers },
  });

describe("headerCountPageInfo (Procore-style cases)", () => {
  it("accounts for the offset on later pages", () => {
    expect(
      headerCountPageInfo(new Headers({ Total: "22", "Per-Page": "20" }), { page: "2" }, 2),
    ).toEqual({ page: 2, perPage: 20, total: 22, returned: 2, state: "terminal" });
  });
  it("does not infer a collection total from a short page", () => {
    expect(headerCountPageInfo(new Headers(), { page: "1", per_page: "20" }, 2)).toEqual({
      page: 1,
      perPage: 20,
      returned: 2,
      state: "unknown",
    });
  });
  it.each(["-1", "2junk", "1.5", "9007199254740992"])(
    "does not trust malformed Total %s",
    (total) => {
      expect(
        headerCountPageInfo(new Headers({ Total: total }), { page: "1", per_page: "20" }, 2).state,
      ).toBe("unknown");
    },
  );
  it.each(['"next"', "next"])("honours a next Link with rel=%s without its URL", (relation) => {
    const result = headerCountPageInfo(
      new Headers({ Link: `<https://untrusted.invalid/anything>; rel=${relation}` }),
      { page: "1", per_page: "20" },
      2,
    );
    expect(result).toMatchObject({ state: "more", nextPage: 2 });
    expect(result).not.toHaveProperty("url");
  });
  it("does not call contradictory or empty-before-total pages terminal", () => {
    expect(
      headerCountPageInfo(
        new Headers({ Total: "2", Link: '<https://example.invalid>; rel="next"' }),
        { per_page: "20" },
        2,
      ).state,
    ).toBe("unknown");
    expect(
      headerCountPageInfo(new Headers({ Total: "22", "Per-Page": "20" }), { page: "2" }, 0).state,
    ).toBe("unknown");
    expect(headerCountPageInfo(new Headers({ Total: "1" }), {}, 2).state).toBe("unknown");
  });
  it("does not claim completeness from malformed pages or page sizes", () => {
    expect(headerCountPageInfo(new Headers({ Total: "1" }), { page: "invalid" }, 1).state).toBe(
      "unknown",
    );
    expect(
      headerCountPageInfo(new Headers({ Total: "1", "Per-Page": "bad" }), { per_page: "20" }, 1)
        .state,
    ).toBe("unknown");
  });
  it("a full first page under the total has a next page", () => {
    expect(
      headerCountPageInfo(new Headers({ Total: "45", "Per-Page": "20" }), { page: "1" }, 20),
    ).toEqual({ page: 1, perPage: 20, total: 45, returned: 20, state: "more", nextPage: 2 });
  });
  it("reads other header and parameter names", () => {
    expect(
      headerCountPageInfo(new Headers({ "X-Total-Count": "3", "X-Per-Page": "2" }), { p: "2" }, 1, {
        pageParam: "p",
        totalHeader: "X-Total-Count",
        perPageHeader: "X-Per-Page",
      }),
    ).toMatchObject({ page: 2, total: 3, state: "terminal" });
  });
});

const list = op({
  id: "rfis.list",
  group: "rfis",
  title: "RFIs",
  method: "GET",
  path: "/rest/v1.0/projects/{project_id}/rfis",
  extraQuery: ["page", "per_page"],
});

function hooks(
  routes: Parameters<typeof fakeFetch>[0],
  paginator: Paginator,
  extra: Partial<ExecuteHooks> = {},
  calls: FakeFetchCall[] = [],
): ExecuteHooks {
  const client = new VendorClient({
    vendorLabel: "Example",
    baseUrl: BASE,
    auth: new RequestTokenSource("tok"),
    fetchImpl: fakeFetch(routes, calls),
    sleep: async () => {},
  });
  return {
    ...clientRequestHooks(client),
    naming: { prefix: "ex" },
    paginatorFor: () => paginator,
    ...extra,
  };
}

describe("headerCountPaginator", () => {
  const pages: Record<string, Response> = {};
  const routes = {
    "/rest/v1.0/projects/7/rfis": (url: string) => {
      const page = new URL(url).searchParams.get("page") ?? "1";
      return (
        pages[page] ??
        json([{ id: Number(page) * 10 }, { id: Number(page) * 10 + 1 }], {
          Total: "5",
          "Per-Page": "2",
        })
      );
    },
  };

  it("puts the next page number on the envelope", async () => {
    const out = (await executeOp(
      list,
      { project_id: "7" },
      hooks(routes, headerCountPaginator()),
    )) as Record<string, unknown>;
    expect(out.nextCursor).toBe("2");
    expect(out.total).toBe(5);
    expect(out.hint).toBe("More results: pass nextCursor as page in args.");
  });

  it("collectOpPages follows the page numbers to the total", async () => {
    pages["3"] = json([{ id: 30 }], { Total: "5", "Per-Page": "2" });
    const calls: FakeFetchCall[] = [];
    const got = await collectOpPages(
      list,
      { project_id: "7" },
      hooks(routes, headerCountPaginator(), {}, calls),
      { maxPages: 10, maxItems: 100, deadlineMs: 5000, signal: new AbortController().signal },
    );
    expect(got.items).toHaveLength(5);
    expect(got.completeness).toMatchObject({ state: "complete", total: 5 });
    expect(calls.map((c) => new URL(c.url).searchParams.get("page"))).toEqual([null, "2", "3"]);
  });

  it("refuses a cursor that is not a page number", () => {
    const p = headerCountPaginator();
    expect(() => p.apply({ query: {} }, "0")).toThrow(/Invalid page cursor/);
    expect(() => p.apply({ query: {} }, "2x")).toThrow(/Invalid page cursor/);
    expect(p.apply({ query: { per_page: "2" } }, "3").query).toEqual({ per_page: "2", page: "3" });
  });

  it("an unknown page is partial, not the last", async () => {
    const out = (await executeOp(
      list,
      { project_id: "7" },
      hooks({ "/rest/v1.0/projects/7/rfis": () => json([{ id: 1 }]) }, headerCountPaginator()),
    )) as Record<string, unknown>;
    expect(out.partial).toBe(true);
    expect(out.nextCursor).toBeUndefined();
  });
});

describe("pagingEnvelope: untouched", () => {
  const routes = {
    "/rest/v1.0/projects/7/rfis": () => json([{ id: 1 }], { Total: "5", "Per-Page": "1" }),
  };
  const shapePayload = (payload: unknown) => ({
    data: payload,
    truncated: false,
    own_paging: { page: 1 },
  });

  it("default: the kit writes its own hint and cursor", async () => {
    const out = (await executeOp(
      list,
      { project_id: "7" },
      hooks(routes, headerCountPaginator(), { shapePayload }),
    )) as Record<string, unknown>;
    expect(out).toHaveProperty("hint");
    expect(out).toHaveProperty("nextCursor", "2");
  });

  it("untouched: the shaper's envelope is returned as it shaped it", async () => {
    const out = await executeOp(
      list,
      { project_id: "7" },
      hooks(routes, headerCountPaginator(), { shapePayload, pagingEnvelope: "untouched" }),
    );
    expect(out).toEqual({ data: [{ id: 1 }], truncated: false, own_paging: { page: 1 } });
  });

  it("untouched still refuses a next link on another origin", async () => {
    const evil = {
      "/rest/v1.0/projects/7/rfis": () =>
        json([{ id: 1 }], { Link: '<https://evil.example/next?cursor=x>; rel="next"' }),
    };
    const { linkHeaderPaginator } = await import("../src/catalog/index.js");
    await expect(
      executeOp(
        list,
        { project_id: "7" },
        hooks(evil, linkHeaderPaginator(), { shapePayload, pagingEnvelope: "untouched" }),
      ),
    ).rejects.toThrow();
  });
});

describe("collectPages vendorErrors", () => {
  class VendorError extends Error {
    readonly status = 400;
  }
  const failing = async () => {
    throw new VendorError("Notion refused the request to /v1/search (validation_error)");
  };
  const budget = { maxPages: 3, maxItems: 10, deadlineMs: 5000 };

  it("default: a vendor error becomes an opaque ConnectorFailure, as before", async () => {
    const err = await collectPages(failing, {
      ...budget,
      signal: new AbortController().signal,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectorFailure);
    expect((err as ConnectorFailure).toJSON()).toEqual({ code: "unavailable" });
  });

  it("original: the fetch's own error is rethrown unchanged", async () => {
    const err = await collectPages(failing, {
      ...budget,
      signal: new AbortController().signal,
      vendorErrors: "original",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VendorError);
    expect((err as VendorError).status).toBe(400);
  });

  it("original: cancellation and budget outcomes are unchanged", async () => {
    const ctl = new AbortController();
    ctl.abort();
    await expect(
      collectPages(failing, { ...budget, signal: ctl.signal, vendorErrors: "original" }),
    ).rejects.toMatchObject({ name: "ConnectorFailure" });
    const limited = await collectPages(
      async () => {
        throw new ConnectorFailure({ code: "rate-limited" });
      },
      { ...budget, signal: new AbortController().signal, vendorErrors: "original" },
    );
    expect(limited.completeness).toMatchObject({ state: "partial", reason: "budget" });
  });
});
