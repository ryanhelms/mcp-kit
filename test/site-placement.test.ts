import { describe, expect, it } from "vitest";
import { FixedTokenSource, RequestTokenSource } from "../src/auth/tokenSource.js";
import {
  buildCatalogIndex,
  clientRequestHooks,
  createSiteContext,
  executeById,
  op,
  type ExecuteHooks,
  type Site,
  type SiteContextOptions,
} from "../src/catalog/index.js";
import { VendorClient } from "../src/client/vendorClient.js";
import { createListSitesTool } from "../src/primitives/index.js";
import { fakeFetch, type FakeFetchCall } from "../src/testing/server.js";

/*
 * Site context:
 * - `header`: the chosen site goes in a request header (Procore-Company-Id),
 *   on the ops `header.when` selects, as well as or instead of a path.
 * - `unlisted: "pass-through"`: a site the caller's list lacks is sent to the
 *   vendor, which decides with the caller's own token. It is never cached or
 *   listed, and never becomes a default.
 * - `listTool`: the list tool's name, used in hints and by createListSitesTool.
 */

const C1: Site = { id: "10", name: "Acme" };
const C2: Site = { id: "20", name: "Beta" };

const catalog = buildCatalogIndex([
  op({ id: "rfis.list", group: "rfis", title: "RFIs", method: "GET", path: "/rest/v1.0/rfis" }),
  op({ id: "me.get", group: "me", title: "Me", method: "GET", path: "/rest/v1.0/me" }),
]);

function setup(sites: Site[], extra: Partial<SiteContextOptions> = {}) {
  let resolves = 0;
  const site = createSiteContext({
    key: "company_id",
    label: "company",
    resolve: async () => {
      resolves += 1;
      return sites;
    },
    header: { name: "Procore-Company-Id", when: (o) => o.id !== "me.get" },
    ...extra,
  });
  const calls: FakeFetchCall[] = [];
  const auth = new RequestTokenSource("tok");
  const client = new VendorClient({
    vendorLabel: "Procore",
    baseUrl: "https://api.procore.com",
    auth,
    fetchImpl: fakeFetch({ "/": () => ({ ok: true }) }, calls),
  });
  const hooks: ExecuteHooks = {
    ...clientRequestHooks(client),
    naming: { prefix: "procore" },
    site: site.bind(auth),
    headersFor: () => ({ "procore-company-id": "999", "X-Other": "kept" }),
  };
  const headerOf = (i: number) => new Headers(calls[i]!.init?.headers).get("procore-company-id");
  return { site, calls, hooks, headerOf, resolves: () => resolves, auth };
}

describe("site header placement", () => {
  it("sends the chosen site as the header, overriding a header hook's copy", async () => {
    const { calls, hooks, headerOf } = setup([C1, C2]);
    await executeById(catalog, "rfis.list", { company_id: "Beta" }, hooks);
    expect(headerOf(0)).toBe("20");
    expect(new Headers(calls[0]!.init?.headers).get("x-other")).toBe("kept");
    // The key never reaches the query.
    expect(calls[0]!.url).toBe("https://api.procore.com/rest/v1.0/rfis");
  });

  it("an op `when` leaves out is sent without the header and without choosing", async () => {
    const { hooks, headerOf, resolves } = setup([C1, C2]);
    await executeById(catalog, "me.get", {}, hooks);
    expect(headerOf(0)).toBe("999");
    expect(resolves()).toBe(0);
  });

  it("with several sites and no choice, refuses, naming the configured list tool", async () => {
    const { hooks } = setup([C1, C2], { listTool: "procore_list_companies" });
    await expect(executeById(catalog, "rfis.list", {}, hooks)).rejects.toMatchObject({
      message: expect.stringMatching(/2 companys|2 companies/),
      hint: expect.stringMatching(/procore_list_companies/),
    });
  });

  it("without `header`, an op whose path names no site sends none (0.10 behaviour)", async () => {
    const { calls, hooks } = setup([C1], { header: undefined });
    await executeById(catalog, "rfis.list", {}, hooks);
    expect(new Headers(calls[0]!.init?.headers).get("procore-company-id")).toBe("999");
  });
});

describe("unlisted site policy", () => {
  it("default: a site the list lacks is refused, as before", async () => {
    const { hooks, calls } = setup([C1]);
    await expect(
      executeById(catalog, "rfis.list", { company_id: "30" }, hooks),
    ).rejects.toMatchObject({ message: expect.stringMatching(/not one this caller can reach/) });
    expect(calls).toHaveLength(0);
  });

  it("pass-through: the vendor gets the id and decides; nothing is cached as trusted", async () => {
    const { hooks, headerOf, site, auth } = setup([C1], { unlisted: "pass-through" });
    await executeById(catalog, "rfis.list", { company_id: "30" }, hooks);
    expect(headerOf(0)).toBe("30");
    // Not added to the caller's list, so it is never listed, and never the
    // site chosen without asking.
    expect(await site.bind(auth).sites()).toEqual([C1]);
    await executeById(catalog, "rfis.list", {}, hooks);
    expect(headerOf(1)).toBe("10");
  });

  it("pass-through still resolves a listed name to its id", async () => {
    const { hooks, headerOf } = setup([C1, C2], { unlisted: "pass-through" });
    await executeById(catalog, "rfis.list", { company_id: "Beta" }, hooks);
    expect(headerOf(0)).toBe("20");
  });

  it.each(["..", "1\r\nX-Evil: 1", "a/b", "-x", "x".repeat(300)])(
    "pass-through refuses a value that is not an id: %j",
    async (value) => {
      const { hooks, calls } = setup([C1], { unlisted: "pass-through" });
      await expect(executeById(catalog, "rfis.list", { company_id: value }, hooks)).rejects.toThrow(
        /not one this caller can reach/,
      );
      expect(calls).toHaveLength(0);
    },
  );

  it("pass-through honours a server's own id check", async () => {
    const { hooks, calls } = setup([C1], {
      unlisted: "pass-through",
      isSiteId: (v) => /^[1-9][0-9]*$/.test(v),
    });
    await expect(executeById(catalog, "rfis.list", { company_id: "abc" }, hooks)).rejects.toThrow(
      /not one this caller can reach/,
    );
    expect(calls).toHaveLength(0);
  });

  it.each(["1\r\nX-Evil: 1", "1\nX: y", "a\u0000b", "a b", "\t1"])(
    "a permissive isSiteId still cannot put %j into the header",
    async (value) => {
      const { hooks, calls } = setup([C1], { unlisted: "pass-through", isSiteId: () => true });
      await expect(executeById(catalog, "rfis.list", { company_id: value }, hooks)).rejects.toThrow(
        /not one this caller can reach/,
      );
      expect(calls).toHaveLength(0);
    },
  );

  it.each([
    ["../admin", "..%2Fadmin"],
    ["%2F..%2Fadmin", "%252F..%252Fadmin"],
    ["a/b", "a%2Fb"],
  ])("a permissive isSiteId cannot change the path with %j", async (value, encoded) => {
    const pathCatalog = buildCatalogIndex([
      op({
        id: "x.get",
        group: "x",
        title: "X",
        method: "GET",
        path: "/rest/v1.0/companies/{company_id}/x",
      }),
    ]);
    const { hooks, calls } = setup([C1], {
      unlisted: "pass-through",
      isSiteId: () => true,
      header: undefined,
    });
    await executeById(pathCatalog, "x.get", { company_id: value }, hooks);
    expect(calls[0]!.url).toBe(`https://api.procore.com/rest/v1.0/companies/${encoded}/x`);
  });

  it.each(["..", "."])("a permissive isSiteId cannot pass the dot segment %j", async (value) => {
    const { hooks, calls } = setup([C1], { unlisted: "pass-through", isSiteId: () => true });
    await expect(executeById(catalog, "rfis.list", { company_id: value }, hooks)).rejects.toThrow(
      /not one this caller can reach/,
    );
    expect(calls).toHaveLength(0);
  });

  it("pass-through refuses two different values", async () => {
    const { hooks, calls } = setup([C1], { unlisted: "pass-through", pathParam: "cid" });
    await expect(
      executeById(catalog, "rfis.list", { company_id: "30", cid: "40" }, hooks),
    ).rejects.toThrow(/Conflicting company choices/);
    expect(calls).toHaveLength(0);
  });

  it("pass-through works for a path placement too", async () => {
    const pathCatalog = buildCatalogIndex([
      op({
        id: "x.get",
        group: "x",
        title: "X",
        method: "GET",
        path: "/rest/v1.0/companies/{company_id}/x",
      }),
    ]);
    const { hooks, calls } = setup([C1], { unlisted: "pass-through", header: undefined });
    await executeById(pathCatalog, "x.get", { company_id: "30" }, hooks);
    expect(calls[0]!.url).toBe("https://api.procore.com/rest/v1.0/companies/30/x");
  });
});

describe("configurable list tool", () => {
  it("default name and description are unchanged", () => {
    const site = createSiteContext({ resolve: async () => [] });
    const tool = createListSitesTool({ prefix: "atl", site });
    expect(tool.name).toBe("atl_list_sites");
    expect(site.contextSchema.site!.description).toBe(
      "Which site to work in: its id, name or URL from the list_sites tool. Omit when this sign-in has only one.",
    );
  });

  it("listTool names the tool and the context field points at it", () => {
    const site = createSiteContext({
      key: "company_id",
      label: "company",
      listTool: "procore_list_companies",
      resolve: async () => [],
    });
    expect(site.listTool).toBe("procore_list_companies");
    expect(createListSitesTool({ prefix: "procore", site }).name).toBe("procore_list_companies");
    expect(site.contextSchema.company_id!.description).toMatch(/procore_list_companies/);
  });
});

describe("No automatic pick, optional header, the server's own wording", () => {
  it("pickOnlySite: false asks the caller to choose even when there is one site", async () => {
    const { hooks, calls } = setup([C1], {
      pickOnlySite: false,
      listTool: "procore_list_companies",
    });
    await expect(executeById(catalog, "rfis.list", {}, hooks)).rejects.toThrow(
      /Choose a company with "company_id"/,
    );
    expect(calls).toHaveLength(0);
    await executeById(catalog, "rfis.list", { company_id: "10" }, hooks);
    expect(new Headers(calls[0]!.init?.headers).get("procore-company-id")).toBe("10");
  });

  it("default: the only site is still chosen without asking", async () => {
    const { hooks, headerOf } = setup([C1]);
    await executeById(catalog, "rfis.list", {}, hooks);
    expect(headerOf(0)).toBe("10");
  });

  it("header.optional: no site named, no header and no list call; a named one is sent", async () => {
    const { hooks, calls, resolves } = setup([C1], {
      header: { name: "Procore-Company-Id", when: (o) => o.id !== "me.get", optional: true },
      unlisted: "pass-through",
    });
    hooks.headersFor = () => ({ "X-Other": "kept" });
    await executeById(catalog, "rfis.list", {}, hooks);
    expect(new Headers(calls[0]!.init?.headers).has("procore-company-id")).toBe(false);
    expect(resolves()).toBe(0);
    await executeById(catalog, "rfis.list", { company_id: "30" }, hooks);
    expect(new Headers(calls[1]!.init?.headers).get("procore-company-id")).toBe("30");
  });

  it("header.optional does not apply when the path needs the site", async () => {
    const pathCatalog = buildCatalogIndex([
      op({
        id: "x.get",
        group: "x",
        title: "X",
        method: "GET",
        path: "/rest/v1.0/companies/{company_id}/x",
      }),
    ]);
    const { hooks, calls } = setup([C1], {
      header: { name: "Procore-Company-Id", optional: true },
    });
    await executeById(pathCatalog, "x.get", {}, hooks);
    expect(calls[0]!.url).toBe("https://api.procore.com/rest/v1.0/companies/10/x");
  });

  it("contextDescription keeps the server's own description of the field", () => {
    const site = createSiteContext({
      key: "company_id",
      contextDescription: "Company id when the call is company-scoped.",
      resolve: async () => [],
    });
    expect(site.contextSchema.company_id!.description).toBe(
      "Company id when the call is company-scoped.",
    );
  });

  it("the list tool takes a description, from the context or the tool's own options", () => {
    const site = createSiteContext({
      key: "company_id",
      listTool: "procore_list_companies",
      listToolDescription: "Lists Procore companies the signed-in user can reach.",
      resolve: async () => [],
    });
    expect(createListSitesTool({ prefix: "procore", site }).description).toBe(
      "Lists Procore companies the signed-in user can reach.",
    );
    expect(createListSitesTool({ prefix: "procore", site, description: "Own." }).description).toBe(
      "Own.",
    );
    const plain = createSiteContext({ resolve: async () => [] });
    expect(createListSitesTool({ prefix: "atl", site: plain }).description).toMatch(
      /^Lists the sites this sign-in can reach/,
    );
  });
});

describe("FixedTokenSource", () => {
  it("returns the token and describes itself as the machine's credential", async () => {
    const source = new FixedTokenSource("secret_abc");
    expect(await source.getAccessToken()).toBe("secret_abc");
    expect(source.describe()).toEqual({ expiresAt: null, scope: null, origin: "machine-store" });
  });

  it("never serialises or prints the token", () => {
    const source = new FixedTokenSource("secret_abc");
    expect(JSON.stringify(source)).not.toContain("secret_abc");
    expect(String(source)).not.toContain("secret_abc");
    expect(Object.keys(source)).toEqual([]);
    expect(Object.isFrozen(source)).toBe(true);
  });

  it.each(["", " ", "a b", "tok\n"])("refuses an empty or spaced token %j", (token) => {
    expect(() => new FixedTokenSource(token)).toThrow(/integration token/);
  });

  it("can be named for messages without the token", () => {
    expect(() => new FixedTokenSource("", { envVar: "NOTION_MCP_TOKEN" })).toThrow(
      /NOTION_MCP_TOKEN/,
    );
  });
});
