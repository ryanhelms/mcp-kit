import { describe, expect, it } from "vitest";
import { RequestTokenSource } from "../src/auth/tokenSource.js";
import {
  buildGroupedCatalog,
  catalogGroupOf,
  clientRequestHooks,
  createSiteContext,
  executeById,
  executeOp,
  op,
  tokenPaginator,
  type CatalogOp,
  type ExecuteHooks,
} from "../src/catalog/index.js";
import { listEnvelope } from "../src/compaction/envelope.js";
import { VendorClient } from "../src/client/vendorClient.js";
import { fakeFetch, type FakeFetchCall } from "../src/testing/server.js";

const jiraOps: CatalogOp[] = [
  op({
    id: "jira.issues.get",
    group: "jira.issues",
    title: "Issue",
    method: "GET",
    path: "/rest/api/3/issue/{issueIdOrKey}",
  }),
  op({
    id: "jira.search.jql",
    group: "jira.search",
    title: "Search",
    method: "GET",
    path: "/rest/api/3/search/jql",
  }),
];
const confluenceOps: CatalogOp[] = [
  op({
    id: "confluence.pages.list",
    group: "confluence-pages",
    title: "Pages",
    method: "GET",
    path: "/wiki/api/v2/pages",
  }),
];

const SITE = createSiteContext({ pathParam: "cloudId", resolve: async () => [{ id: "c-1" }] });

/** Hooks with a verified site bound: what a site group needs. */
function hooks(calls: FakeFetchCall[]): ExecuteHooks {
  const h = bare(calls);
  return { ...h, site: SITE.bind(new RequestTokenSource("tok")) };
}

/** Hooks with no site bound. */
function bare(calls: FakeFetchCall[]): ExecuteHooks {
  const client = new VendorClient({
    vendorLabel: "Atlassian",
    baseUrl: "https://api.atlassian.com",
    auth: new RequestTokenSource("tok"),
    fetchImpl: fakeFetch(
      {
        "/rest/api/3/search/jql": () => ({ issues: [{ id: "1" }], nextPageToken: "t2" }),
        "/rest/api/3/issue/": () => ({ id: "1", key: "A-1" }),
        "/wiki/api/v2/pages": () => ({ results: [{ id: "p1" }] }),
      },
      calls,
    ),
  });
  return { ...clientRequestHooks(client), naming: { prefix: "atlassian" } };
}

describe("buildGroupedCatalog", () => {
  it("indexes several groups as one closed world", () => {
    const catalog = buildGroupedCatalog([
      { name: "jira", basePath: "/ex/jira/{cloudId}", ops: jiraOps },
      { name: "confluence", basePath: "/ex/confluence/{cloudId}", ops: confluenceOps },
    ]);
    expect(catalog.all.map((o) => o.id)).toEqual([
      "jira.issues.get",
      "jira.search.jql",
      "confluence.pages.list",
    ]);
    expect(catalog.groups.map((g) => g.name)).toEqual(["jira", "confluence"]);
    expect(catalogGroupOf(catalog.byId.get("confluence.pages.list")!)?.name).toBe("confluence");
    // The caller's own ops are not changed.
    expect(catalogGroupOf(confluenceOps[0]!)).toBeUndefined();
    expect(confluenceOps[0]!.path).toBe("/wiki/api/v2/pages");
  });

  it("refuses an op id that two groups share", () => {
    expect(() =>
      buildGroupedCatalog([
        { name: "jira", ops: jiraOps },
        { name: "jira-again", ops: [jiraOps[0]!] },
      ]),
    ).toThrow(/jira\.issues\.get.*both "jira" and "jira-again"/);
  });

  it("refuses two groups with one name, and a group with no ops", () => {
    expect(() =>
      buildGroupedCatalog([
        { name: "jira", ops: [jiraOps[0]!] },
        { name: "jira", ops: [jiraOps[1]!] },
      ]),
    ).toThrow(/group name "jira"/);
    expect(() => buildGroupedCatalog([{ name: "empty", ops: [] }])).toThrow(/no ops/);
  });
});

describe("executeOp in a group", () => {
  it("prefixes the group's base path, with its placeholders filled", async () => {
    const calls: FakeFetchCall[] = [];
    const catalog = buildGroupedCatalog([
      { name: "jira", basePath: "/ex/jira/{cloudId}", ops: jiraOps },
      { name: "confluence", basePath: "/ex/confluence/{cloudId}", ops: confluenceOps },
    ]);
    await executeById(
      catalog,
      "jira.issues.get",
      { cloudId: "c-1", issueIdOrKey: "A-1" },
      hooks(calls),
    );
    await executeById(catalog, "confluence.pages.list", { cloudId: "c-1" }, hooks(calls));
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.atlassian.com/ex/jira/c-1/rest/api/3/issue/A-1",
      "https://api.atlassian.com/ex/confluence/c-1/wiki/api/v2/pages",
    ]);
  });

  it("the base path's placeholders never leak into the query", async () => {
    const calls: FakeFetchCall[] = [];
    const catalog = buildGroupedCatalog([
      { name: "jira", basePath: "/ex/jira/{cloudId}", ops: jiraOps },
    ]);
    await executeById(catalog, "jira.search.jql", { cloudId: "c-1", jql: "x" }, hooks(calls));
    expect(calls[0]!.url).toBe("https://api.atlassian.com/ex/jira/c-1/rest/api/3/search/jql?jql=x");
  });

  it("uses the group's shaper and paginator over the hooks' own", async () => {
    const catalog = buildGroupedCatalog([
      {
        name: "jira",
        basePath: "/ex/jira/{cloudId}",
        ops: jiraOps,
        paginator: (o) =>
          o.id === "jira.search.jql" ? tokenPaginator({ items: "issues" }) : undefined,
        shapePayload: (payload) =>
          listEnvelope(((payload as { issues: unknown[] }).issues ?? []).map(() => "shaped")),
      },
      { name: "confluence", basePath: "/ex/confluence/{cloudId}", ops: confluenceOps },
    ]);
    const h = { ...hooks([]), shapePayload: () => listEnvelope(["hook"]) };
    const jira = (await executeById(catalog, "jira.search.jql", { cloudId: "c-1" }, h)) as {
      data: unknown[];
      nextCursor?: string;
    };
    expect(jira.data).toEqual(["shaped"]);
    expect(jira.nextCursor).toBe("t2");
    const conf = (await executeById(catalog, "confluence.pages.list", { cloudId: "c-1" }, h)) as {
      data: unknown[];
    };
    expect(conf.data).toEqual(["hook"]);
  });

  it("an op outside any group runs exactly as in 0.9", async () => {
    const calls: FakeFetchCall[] = [];
    const plain = op({
      id: "plain.search",
      group: "plain",
      title: "Search",
      method: "GET",
      path: "/rest/api/3/search/jql",
    });
    await executeOp(plain, { jql: "x", cloudId: "c-1" }, bare(calls));
    expect(calls[0]!.url).toBe("https://api.atlassian.com/rest/api/3/search/jql?jql=x&cloudId=c-1");
  });

  it("refuses a site group with no verified site bound, even when args carry cloudId", async () => {
    const calls: FakeFetchCall[] = [];
    const catalog = buildGroupedCatalog([
      { name: "jira", basePath: "/ex/jira/{cloudId}", ops: jiraOps },
    ]);
    await expect(
      executeById(catalog, "jira.search.jql", { cloudId: "c-1" }, bare(calls)),
    ).rejects.toThrow(/no verified site/);
    expect(calls).toHaveLength(0);
  });

  it("refuses to run a grouped op's original object, which would drop the base path", async () => {
    const calls: FakeFetchCall[] = [];
    const mine = [
      op({ id: "g.list", group: "g", title: "List", method: "GET", path: "/rest/list" }),
    ];
    buildGroupedCatalog([{ name: "g", basePath: "/ex/g", ops: mine }]);
    await expect(executeOp(mine[0]!, {}, bare(calls))).rejects.toThrow(/grouped catalog/);
    expect(calls).toHaveLength(0);
  });
});
