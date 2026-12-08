import { describe, expect, it } from "vitest";
import { RequestTokenSource } from "../src/auth/tokenSource.js";
import {
  buildCatalogIndex,
  clientRequestHooks,
  collectOpPages,
  executeOp,
  linkHeaderPaginator,
  linksNextPaginator,
  offsetPaginator,
  op,
  parseLinkHeader,
  tokenPaginator,
  type ExecuteHooks,
  type Paginator,
} from "../src/catalog/index.js";
import { collectPages } from "../src/client/coverage.js";
import { VendorClient } from "../src/client/vendorClient.js";
import { fakeFetch, type FakeFetchCall } from "../src/testing/server.js";

const BASE = "https://api.example.com";

function client(routes: Parameters<typeof fakeFetch>[0], calls: FakeFetchCall[] = []) {
  return new VendorClient({
    vendorLabel: "Example",
    baseUrl: BASE,
    auth: new RequestTokenSource("tok"),
    fetchImpl: fakeFetch(routes, calls),
    sleep: async () => {},
  });
}

const json = (value: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), {
    status: 200,
    headers: { "Content-Type": "application/json", ...headers },
  });

const search = op({
  id: "jira.search.jql",
  group: "jira.search",
  title: "Search",
  method: "GET",
  path: "/rest/api/3/search/jql",
});
const pages = op({
  id: "confluence.pages.list",
  group: "confluence-pages",
  title: "Pages",
  method: "GET",
  path: "/wiki/api/v2/pages",
});

function hooksFor(c: VendorClient, paginator?: Paginator): ExecuteHooks {
  return {
    ...clientRequestHooks(c),
    naming: { prefix: "ex" },
    ...(paginator ? { paginatorFor: () => paginator } : {}),
  };
}

describe("parseLinkHeader", () => {
  it("reads every rel of a Link header", () => {
    expect(
      parseLinkHeader('</a?cursor=1>; rel="next", <https://x.test/b>; rel="prev base"'),
    ).toEqual({ next: "/a?cursor=1", prev: "https://x.test/b", base: "https://x.test/b" });
    expect(parseLinkHeader(null)).toEqual({});
  });
});

describe("built-in paginators", () => {
  it("token: the next token is the cursor; isLast ends it", () => {
    const p = tokenPaginator({ items: "issues" });
    expect(
      p.read({ data: { issues: [1, 2], nextPageToken: "t2" }, request: { query: {} } }),
    ).toMatchObject({ items: [1, 2], cursor: "t2", done: false });
    expect(
      p.read({ data: { issues: [3], nextPageToken: "t3", isLast: true }, request: { query: {} } }),
    ).toEqual({ items: [3], done: true, total: undefined });
    expect(p.apply({ query: { jql: "x" } }, "t2")).toEqual({
      query: { jql: "x", nextPageToken: "t2" },
    });
  });

  it("token in a body: the cursor goes back as a body field", () => {
    const p = tokenPaginator({ items: "issues", in: "body" });
    expect(p.apply({ query: {}, body: { jql: "x" } }, "t2")).toEqual({
      query: {},
      body: { jql: "x", nextPageToken: "t2" },
    });
  });

  it("offset: startAt plus rows, ended by total or isLast", () => {
    const p = offsetPaginator({ items: "values" });
    expect(
      p.read({ data: { values: [1, 2], startAt: 0, total: 5 }, request: { query: {} } }),
    ).toMatchObject({ cursor: "2", total: 5, done: false });
    expect(p.read({ data: { values: [5], startAt: 4, total: 5 }, request: { query: {} } })).toEqual(
      { items: [5], total: 5, done: true },
    );
    expect(
      p.read({ data: { values: [1], isLast: true }, request: { query: { startAt: "9" } } }),
    ).toEqual({ items: [1], total: undefined, done: true });
    // A bare array with no total: a full page may have more, a short one is the last.
    const bare = offsetPaginator({ pageSize: 2 });
    expect(bare.read({ data: [1, 2], request: { query: { startAt: "4" } } })).toMatchObject({
      cursor: "6",
      done: false,
    });
    expect(bare.read({ data: [1], request: { query: {} } })).toMatchObject({ done: true });
  });

  it("link header: the cursor is the next link's cursor parameter", () => {
    const p = linkHeaderPaginator();
    const headers = new Headers({ Link: '</wiki/api/v2/pages?cursor=c2&limit=2>; rel="next"' });
    const resolveLink = (href: string) => new URL(href, `${BASE}/wiki/api/v2/pages`);
    expect(
      p.read({ data: { results: [1] }, headers, request: { query: {} }, resolveLink }),
    ).toMatchObject({ items: [1], cursor: "c2", done: false });
    expect(
      p.read({ data: { results: [1] }, headers: new Headers(), request: { query: {} } }),
    ).toMatchObject({ done: true });
  });

  it("_links.next: carries the extra parameters the vendor wants back", () => {
    const p = linksNextPaginator({ carry: { next: "true" } });
    const resolveLink = (href: string) => new URL(href, `${BASE}/wiki/rest/api/search`);
    expect(
      p.read({
        data: { results: [1], _links: { next: "/rest/api/search?next=true&cursor=k2" } },
        request: { query: {} },
        resolveLink,
      }),
    ).toMatchObject({ cursor: "k2", done: false });
    expect(p.apply({ query: { cql: "x" } }, "k2")).toEqual({
      query: { cql: "x", cursor: "k2", next: "true" },
    });
  });
});

describe("executeOp with a paginator", () => {
  it("token: nextCursor and a hint naming the parameter", async () => {
    const c = client({ "/search/jql": () => ({ issues: [{ id: 1 }], nextPageToken: "t2" }) });
    const env = (await executeOp(search, {}, hooksFor(c, tokenPaginator({ items: "issues" })))) as {
      nextCursor?: string;
      hint?: string;
    };
    expect(env.nextCursor).toBe("t2");
    expect(env.hint).toContain("nextPageToken");
  });

  it("link header: reads the cursor from the response headers", async () => {
    const c = client({
      "/wiki/api/v2/pages": () =>
        json({ results: [{ id: "p1" }] }, { Link: '</wiki/api/v2/pages?cursor=c2>; rel="next"' }),
    });
    const env = (await executeOp(pages, {}, hooksFor(c, linkHeaderPaginator()))) as {
      nextCursor?: string;
    };
    expect(env.nextCursor).toBe("c2");
  });

  it("refuses a next link on another origin before it is followed", async () => {
    const c = client({
      "/wiki/api/v2/pages": () =>
        json(
          { results: [{ id: "p1" }] },
          { Link: '<https://evil.example/wiki/api/v2/pages?cursor=c2>; rel="next"' },
        ),
    });
    await expect(executeOp(pages, {}, hooksFor(c, linkHeaderPaginator()))).rejects.toThrow(
      /Refusing to send a Example token to https:\/\/evil\.example/,
    );
  });

  it("refuses a protocol-relative next link too", async () => {
    const c = client({
      "/wiki/rest/api/search": () => ({
        results: [],
        _links: { next: "//evil.example/rest/api/search?cursor=k2" },
      }),
    });
    const cql = op({
      id: "confluence.search",
      group: "confluence-search",
      title: "Search",
      method: "GET",
      path: "/wiki/rest/api/search",
    });
    await expect(executeOp(cql, {}, hooksFor(c, linksNextPaginator()))).rejects.toThrow(
      /evil\.example/,
    );
  });

  it("without an origin guard, a next link is not trusted", async () => {
    const hooks: ExecuteHooks = {
      request: async () => ({ results: [], _links: { next: "/x?cursor=k2" } }),
      naming: { prefix: "ex" },
      paginatorFor: () => linksNextPaginator(),
    };
    await expect(executeOp(pages, {}, hooks)).rejects.toThrow(/origin guard/);
  });

  it("a next link with no cursor keeps the shaper's cursor and says the page is partial", async () => {
    const c = client({
      "/wiki/api/v2/pages": () =>
        json({ results: [{ id: "p1" }] }, { Link: '</wiki/api/v2/pages?other=1>; rel="next"' }),
    });
    const withShaperCursor: ExecuteHooks = {
      ...hooksFor(c, linkHeaderPaginator()),
      shapePayload: () => ({ data: [1], count: 1, truncated: false, nextCursor: "s1" }),
    };
    const kept = (await executeOp(pages, {}, withShaperCursor)) as { nextCursor?: string };
    expect(kept.nextCursor).toBe("s1");
    const env = (await executeOp(pages, {}, hooksFor(c, linkHeaderPaginator()))) as {
      nextCursor?: string;
      hint?: string;
      partial?: boolean;
    };
    expect(env.nextCursor).toBeUndefined();
    expect(env.partial).toBe(true);
    expect(env.hint).toMatch(/more results exist/i);
  });

  it("an offset page whose rows cannot be found is partial, not final", async () => {
    const c = client({ "/search/jql": () => ({ unexpected: true }) });
    const env = (await executeOp(
      search,
      {},
      hooksFor(c, offsetPaginator({ items: "values" })),
    )) as { partial?: boolean; hint?: string };
    expect(env.partial).toBe(true);
  });

  it("an op with no paginator behaves as before", async () => {
    const c = client({ "/search/jql": () => ({ issues: [{ id: 1 }], nextPageToken: "t2" }) });
    const env = (await executeOp(search, {}, hooksFor(c))) as { nextCursor?: string };
    expect(env.nextCursor).toBeUndefined();
  });
});

describe("collectOpPages and collectPages", () => {
  it("follows each paging shape to the end", async () => {
    const calls: FakeFetchCall[] = [];
    const c = client(
      {
        "/search/jql?nextPageToken=t2": () => ({ issues: [{ id: 2 }], isLast: true }),
        "/search/jql": () => ({ issues: [{ id: 1 }], nextPageToken: "t2" }),
        "/wiki/api/v2/pages?cursor=c2": () => ({ results: [{ id: "p2" }] }),
        "/wiki/api/v2/pages": () =>
          json({ results: [{ id: "p1" }] }, { Link: '</wiki/api/v2/pages?cursor=c2>; rel="next"' }),
      },
      calls,
    );
    const budget = {
      maxPages: 5,
      maxItems: 100,
      deadlineMs: 5000,
      signal: new AbortController().signal,
    };
    const jira = await collectOpPages(
      search,
      {},
      hooksFor(c, tokenPaginator({ items: "issues" })),
      budget,
    );
    expect(jira.items).toEqual([{ id: 1 }, { id: 2 }]);
    expect(jira.completeness.state).toBe("complete");
    const conf = await collectOpPages(pages, {}, hooksFor(c, linkHeaderPaginator()), budget);
    expect(conf.items).toEqual([{ id: "p1" }, { id: "p2" }]);
    expect(conf.completeness.state).toBe("complete");
  });

  it("a paginator drives collectPages through pageFetcher", async () => {
    const { pageFetcher } = await import("../src/catalog/index.js");
    const p = offsetPaginator({ items: "values" });
    const seen: string[] = [];
    const fetchPage = pageFetcher(p, { query: {} }, async (req) => {
      seen.push(req.query.startAt ?? "-");
      const start = Number(req.query.startAt ?? 0);
      return { data: { values: start === 0 ? [1, 2] : [3], startAt: start, total: 3 } };
    });
    const out = await collectPages(fetchPage, {
      maxPages: 5,
      maxItems: 10,
      deadlineMs: 5000,
      signal: new AbortController().signal,
    });
    expect(out.items).toEqual([1, 2, 3]);
    expect(out.completeness.state).toBe("complete");
    expect(seen).toEqual(["-", "2"]);
  });
});

it("buildCatalogIndex is unchanged for one-catalog servers", () => {
  expect(buildCatalogIndex([search]).byId.get("jira.search.jql")).toBe(search);
});
