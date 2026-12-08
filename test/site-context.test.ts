import { describe, expect, it } from "vitest";
import { RequestTokenSource } from "../src/auth/tokenSource.js";
import {
  buildGroupedCatalog,
  clientRequestHooks,
  createSiteContext,
  executeById,
  op,
  type ExecuteHooks,
  type Site,
} from "../src/catalog/index.js";
import { VendorClient } from "../src/client/vendorClient.js";
import { createListSitesTool } from "../src/primitives/index.js";
import { fakeFetch, type FakeFetchCall } from "../src/testing/server.js";

const catalog = buildGroupedCatalog([
  {
    name: "jira",
    basePath: "/ex/jira/{cloudId}",
    ops: [
      op({
        id: "jira.myself",
        group: "jira.users",
        title: "Me",
        method: "GET",
        path: "/rest/api/3/myself",
      }),
    ],
  },
  {
    name: "identity",
    ops: [op({ id: "me.get", group: "me", title: "Profile", method: "GET", path: "/me" })],
  },
]);

const A: Site = { id: "cloud-a", name: "alpha", url: "https://alpha.atlassian.net" };
const B: Site = { id: "cloud-b", name: "beta", url: "https://beta.atlassian.net" };

function setup(sitesByToken: Record<string, Site[]>) {
  let resolves = 0;
  const site = createSiteContext({
    key: "site",
    pathParam: "cloudId",
    resolve: async ({ token }) => {
      resolves += 1;
      return sitesByToken[token] ?? [];
    },
  });
  const calls: FakeFetchCall[] = [];
  const hooksFor = (token: string): ExecuteHooks => {
    const auth = new RequestTokenSource(token);
    const client = new VendorClient({
      vendorLabel: "Atlassian",
      baseUrl: "https://api.atlassian.com",
      auth,
      fetchImpl: fakeFetch({ "/": () => ({ ok: true }) }, calls),
    });
    return { ...clientRequestHooks(client), naming: { prefix: "atl" }, site: site.bind(auth) };
  };
  return { site, calls, hooksFor, resolves: () => resolves };
}

describe("site context", () => {
  it("one site is chosen without asking", async () => {
    const { calls, hooksFor } = setup({ t1: [A] });
    await executeById(catalog, "jira.myself", {}, hooksFor("t1"));
    expect(calls[0]!.url).toBe("https://api.atlassian.com/ex/jira/cloud-a/rest/api/3/myself");
  });

  it("several sites need an explicit choice, by id, name or URL", async () => {
    const { calls, hooksFor } = setup({ t1: [A, B] });
    await expect(executeById(catalog, "jira.myself", {}, hooksFor("t1"))).rejects.toMatchObject({
      message: expect.stringMatching(/2 sites/),
      hint: expect.stringMatching(/atl_list_sites/),
    });
    await executeById(catalog, "jira.myself", { site: "cloud-b" }, hooksFor("t1"));
    await executeById(catalog, "jira.myself", { site: "beta" }, hooksFor("t1"));
    await executeById(
      catalog,
      "jira.myself",
      { site: "https://beta.atlassian.net" },
      hooksFor("t1"),
    );
    expect(calls.map((c) => c.url)).toEqual(
      Array(3).fill("https://api.atlassian.com/ex/jira/cloud-b/rest/api/3/myself"),
    );
    // The site key never reaches the query.
    expect(calls.every((c) => !c.url.includes("site="))).toBe(true);
  });

  it("refuses a site the resolver did not return, never trusting the caller", async () => {
    const { calls, hooksFor } = setup({ t1: [A], t2: [B] });
    await expect(
      executeById(catalog, "jira.myself", { site: "cloud-b" }, hooksFor("t1")),
    ).rejects.toThrow(/not one this caller can reach/);
    // Nor by naming the path parameter directly.
    await expect(
      executeById(catalog, "jira.myself", { cloudId: "cloud-b" }, hooksFor("t1")),
    ).rejects.toThrow(/not one this caller can reach/);
    // Nor through the nested args.
    await expect(
      executeById(catalog, "jira.myself", { args: { cloudId: "cloud-b" } }, hooksFor("t1")),
    ).rejects.toThrow(/not one this caller can reach/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a name two sites share, listing both ids", async () => {
    const twin: Site = { id: "cloud-c", name: "alpha", url: "https://alpha2.atlassian.net" };
    const { hooksFor } = setup({ t1: [A, twin] });
    await expect(
      executeById(catalog, "jira.myself", { site: "alpha" }, hooksFor("t1")),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/2 sites are named/),
      hint: expect.stringMatching(/cloud-a.*cloud-c/),
    });
    // The id still picks one.
    await expect(
      executeById(catalog, "jira.myself", { site: "cloud-c" }, hooksFor("t1")),
    ).resolves.toBeDefined();
  });

  it("resolves once for concurrent calls by one caller", async () => {
    let resolves = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const site = createSiteContext({
      resolve: async () => {
        resolves += 1;
        await gate;
        return [A];
      },
    });
    const binding = site.bind(new RequestTokenSource("t1"));
    const both = Promise.all([binding.sites(), binding.sites(), binding.sites()]);
    release();
    expect((await both).map((s) => s.length)).toEqual([1, 1, 1]);
    expect(resolves).toBe(1);
  });

  it("Merges one row per product for the same site, with the union of scopes", async () => {
    const site = createSiteContext({
      resolve: async () => [
        { id: "cloud-a", name: "alpha", scopes: ["read:jira-work", "offline_access"] },
        { id: "cloud-b", name: "beta", scopes: ["read:jira-work"] },
        {
          id: "cloud-a",
          name: "alpha",
          url: "https://alpha.atlassian.net",
          scopes: ["read:confluence-content.all", "offline_access"],
        },
      ],
    });
    const sites = await site.bind(new RequestTokenSource("t")).sites();
    expect(sites).toEqual([
      {
        id: "cloud-a",
        name: "alpha",
        url: "https://alpha.atlassian.net",
        scopes: ["read:jira-work", "offline_access", "read:confluence-content.all"],
      },
      { id: "cloud-b", name: "beta", scopes: ["read:jira-work"] },
    ]);
  });

  it("refuses a caller with no sites", async () => {
    const { hooksFor } = setup({});
    await expect(executeById(catalog, "jira.myself", {}, hooksFor("t9"))).rejects.toThrow(
      /no sites/i,
    );
  });

  it("resolves once per caller, cached by token", async () => {
    const { hooksFor, resolves } = setup({ t1: [A], t2: [B] });
    await executeById(catalog, "jira.myself", {}, hooksFor("t1"));
    await executeById(catalog, "jira.myself", {}, hooksFor("t1"));
    await executeById(catalog, "jira.myself", {}, hooksFor("t2"));
    expect(resolves()).toBe(2);
  });

  it("an op whose path names no site does not resolve one", async () => {
    const { calls, hooksFor, resolves } = setup({});
    await executeById(catalog, "me.get", {}, hooksFor("t1"));
    expect(calls[0]!.url).toBe("https://api.atlassian.com/me");
    expect(resolves()).toBe(0);
  });

  it("list_sites shows the caller's sites and whether a choice is needed", async () => {
    const { site } = setup({ t1: [A, B] });
    const tool = createListSitesTool({ prefix: "atl", site });
    expect(tool.name).toBe("atl_list_sites");
    const out = (await tool.handler({}, { auth: new RequestTokenSource("t1") } as never)) as {
      data: Site[];
      hint: string;
    };
    expect(out.data.map((s) => s.id)).toEqual(["cloud-a", "cloud-b"]);
    expect(out.hint).toMatch(/pass site/);
  });
});
