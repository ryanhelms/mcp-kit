import { describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import type { TokenSource } from "../src/auth/tokenSource.js";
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
import { createListSitesTool, type KitToolContext } from "../src/primitives/index.js";
import { fakeFetch, type FakeFetchCall } from "../src/testing/server.js";
import { McpKitError } from "../src/util/errors.js";

/*
 * The site-context gaps a multi-company vendor hits
 *. Each is opt-in; leaving it out keeps 0.15.0:
 *
 * 1. `passThroughWithoutList`: with `unlisted: "pass-through"`, an id-shaped
 *    value goes to the vendor without listing the caller's sites first.
 * 2. `checkScope` (execute hooks): the server's own scope check runs before
 *    the site is chosen, so a refused call never reads the caller's token.
 * 3. `aliases`: other spellings of the site key (`companyId`). They choose
 *    the same way, never reach the query, and must agree with the key.
 * 4. The list tool's `page`: `page`/`per_page` inputs, and the server's own
 *    rows, paging and `discovery` block in the answer.
 */

const C1: Site = { id: "10", name: "Acme" };
const C2: Site = { id: "20", name: "Beta" };

const catalog = buildCatalogIndex([
  op({ id: "rfis.list", group: "rfis", title: "RFIs", method: "GET", path: "/rest/v1.0/rfis" }),
]);

function setup(extra: Partial<SiteContextOptions> = {}, hookExtra: Partial<ExecuteHooks> = {}) {
  let resolves = 0;
  const site = createSiteContext({
    key: "company_id",
    label: "company",
    resolve: async () => {
      resolves += 1;
      return [C1, C2];
    },
    header: { name: "Procore-Company-Id" },
    ...extra,
  });
  const calls: FakeFetchCall[] = [];
  const getAccessToken = vi.fn(async () => "tok");
  const auth: TokenSource = {
    getAccessToken,
    describe: () => ({ expiresAt: null, scope: null, origin: "request" }),
  };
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
    ...hookExtra,
  };
  const headerOf = (i: number) => new Headers(calls[i]!.init?.headers).get("procore-company-id");
  return { calls, hooks, headerOf, resolves: () => resolves, getAccessToken };
}

describe("site gap 1: pass-through without a list request", () => {
  // Procore's ids are digits, which no company name is: the id check is what
  // tells an id (sent as is) from a name (looked up in the list).
  const digits = (value: string) => /^[1-9][0-9]*$/.test(value);
  const passThrough = {
    unlisted: "pass-through",
    passThroughWithoutList: true,
    isSiteId: digits,
  } as const;

  it("sends an unlisted id with no list request", async () => {
    const { calls, hooks, headerOf, resolves } = setup(passThrough);
    await executeById(catalog, "rfis.list", { company_id: "77" }, hooks);
    expect(resolves()).toBe(0);
    expect(calls).toHaveLength(1);
    expect(headerOf(0)).toBe("77");
  });

  it("a listed id is sent as itself, also without a list request", async () => {
    const { hooks, headerOf, resolves } = setup(passThrough);
    await executeById(catalog, "rfis.list", { company_id: "20" }, hooks);
    expect(resolves()).toBe(0);
    expect(headerOf(0)).toBe("20");
  });

  it("a name still lists, and resolves to its id", async () => {
    const { hooks, headerOf, resolves } = setup(passThrough);
    await executeById(catalog, "rfis.list", { company_id: "Acme" }, hooks);
    expect(resolves()).toBe(1);
    expect(headerOf(0)).toBe("10");
  });

  it("a value isSiteId refuses is still refused, not passed through", async () => {
    const { calls, hooks } = setup(passThrough);
    await expect(executeById(catalog, "rfis.list", { company_id: "x-1" }, hooks)).rejects.toThrow(
      /not one this caller can reach/,
    );
    expect(calls).toHaveLength(0);
  });

  it("needs the server's own id check, so a name is never sent as an id", () => {
    expect(() =>
      createSiteContext({
        resolve: async () => [],
        unlisted: "pass-through",
        passThroughWithoutList: true,
      }),
    ).toThrow(/isSiteId/);
  });

  it("default: pass-through lists first, as in 0.15.0", async () => {
    const { hooks, headerOf, resolves } = setup({ unlisted: "pass-through" });
    await executeById(catalog, "rfis.list", { company_id: "77" }, hooks);
    expect(resolves()).toBe(1);
    expect(headerOf(0)).toBe("77");
  });

  it("has no effect without pass-through: an unlisted id is refused after listing", async () => {
    const { calls, hooks, resolves } = setup({ passThroughWithoutList: true, isSiteId: digits });
    await expect(executeById(catalog, "rfis.list", { company_id: "77" }, hooks)).rejects.toThrow(
      /not one this caller can reach/,
    );
    expect(resolves()).toBe(1);
    expect(calls).toHaveLength(0);
  });
});

describe("site gap 2: the server's scope check runs before the token read", () => {
  const refuse = (_op: unknown, args: Record<string, string>) => {
    if (args.project_id !== undefined && args.projectId !== undefined) {
      if (args.project_id !== args.projectId) throw new McpKitError("Conflicting project scope.");
    }
  };

  it("a refusal from checkScope reads no token, lists nothing and sends nothing", async () => {
    const { calls, hooks, resolves, getAccessToken } = setup({}, { checkScope: refuse });
    await expect(
      executeById(
        catalog,
        "rfis.list",
        { company_id: "Acme", project_id: "1", args: { projectId: "2" } },
        hooks,
      ),
    ).rejects.toThrow(/Conflicting project scope/);
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(resolves()).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("sees the args as the caller gave them, site key included, before the site is chosen", async () => {
    const seen: Record<string, string>[] = [];
    const { hooks, headerOf } = setup(
      {},
      { checkScope: (_op, args) => void seen.push({ ...args }) },
    );
    await executeById(catalog, "rfis.list", { company_id: "Beta", status: "open" }, hooks);
    expect(seen).toEqual([{ company_id: "Beta", status: "open" }]);
    expect(headerOf(0)).toBe("20");
  });

  it("without the hook a site choice still reads the token first, as in 0.15.0", async () => {
    const { hooks, getAccessToken } = setup();
    await executeById(catalog, "rfis.list", { company_id: "Acme" }, hooks);
    expect(getAccessToken).toHaveBeenCalled();
  });
});

describe("site gap 3: alias keys", () => {
  const aliased = { aliases: ["companyId"] } as const;

  it("refuses an alias that disagrees with the key, before any request", async () => {
    const { calls, hooks } = setup(aliased);
    await expect(
      executeById(catalog, "rfis.list", { company_id: "10", args: { companyId: "20" } }, hooks),
    ).rejects.toThrow(/Conflicting company choices in "company_id" and "companyId"/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a disagreement under pass-through too, still without a list request", async () => {
    const { calls, hooks, resolves } = setup({
      ...aliased,
      unlisted: "pass-through",
      passThroughWithoutList: true,
      isSiteId: (value) => /^\d+$/.test(value),
    });
    await expect(
      executeById(catalog, "rfis.list", { company_id: "1", args: { companyId: "2" } }, hooks),
    ).rejects.toThrow(/Conflicting company choices/);
    expect(resolves()).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("an agreeing alias is accepted and never reaches the query", async () => {
    const { calls, hooks, headerOf } = setup(aliased);
    await executeById(catalog, "rfis.list", { company_id: "10", companyId: "Acme" }, hooks);
    expect(headerOf(0)).toBe("10");
    expect(calls[0]!.url).toBe("https://api.procore.com/rest/v1.0/rfis");
  });

  it("the alias alone chooses the site", async () => {
    const { hooks, headerOf } = setup(aliased);
    await executeById(catalog, "rfis.list", { companyId: "Beta" }, hooks);
    expect(headerOf(0)).toBe("20");
  });

  it("default: no aliases, so companyId is an ordinary query parameter, as in 0.15.0", async () => {
    const { calls, hooks } = setup();
    await executeById(catalog, "rfis.list", { company_id: "10", companyId: "20" }, hooks);
    expect(calls[0]!.url).toBe("https://api.procore.com/rest/v1.0/rfis?companyId=20");
  });
});

describe("site gap 4: a paged list tool with the server's discovery block", () => {
  const ctx = {
    auth: { getAccessToken: async () => "tok", describe: () => ({}) },
  } as unknown as KitToolContext;
  const site = createSiteContext({
    key: "company_id",
    label: "company",
    listTool: "procore_list_companies",
    resolve: async () => {
      throw new Error("the paged tool must not call the resolver");
    },
  });

  it("takes page and per_page, and answers with the server's rows, paging and discovery", async () => {
    const asked: { page: number; perPage: number }[] = [];
    const tool = createListSitesTool({
      prefix: "procore",
      site,
      page: async (input, got) => {
        expect(got).toBe(ctx);
        asked.push(input);
        return {
          rows: [{ id: 1, name: "Row 1" }],
          total: 3,
          nextCursor: "2",
          discovery: { version: 1, kind: "companies" },
        };
      },
    });
    expect(Object.keys(tool.inputSchema)).toEqual(["page", "per_page"]);
    const answer = await tool.handler({ page: 1, per_page: 2 }, ctx);
    expect(asked).toEqual([{ page: 1, perPage: 2 }]);
    expect(answer).toEqual({
      data: [{ id: 1, name: "Row 1" }],
      count: 1,
      truncated: false,
      total: 3,
      nextCursor: "2",
      discovery: { version: 1, kind: "companies" },
    });
  });

  it("defaults to page 1 of 20, bounds per_page, and says so in the schema", async () => {
    const asked: { page: number; perPage: number }[] = [];
    const tool = createListSitesTool({
      prefix: "procore",
      site,
      page: async (input) => {
        asked.push(input);
        return { rows: [] };
      },
    });
    await tool.handler({}, ctx);
    expect(asked).toEqual([{ page: 1, perPage: 20 }]);
    const perPage = tool.inputSchema.per_page as unknown as z.ZodNumber;
    const page = tool.inputSchema.page as unknown as z.ZodNumber;
    expect(perPage.safeParse(101).success).toBe(false);
    expect(perPage.safeParse(100).success).toBe(true);
    expect(perPage.description).toBe(
      "Requested page size, from 1 to 100 (default 20). Responses remain byte-budgeted.",
    );
    expect(page.description).toBe("One-based page number; follow nextCursor when supplied.");
    const answer = (await tool.handler({}, ctx)) as Record<string, unknown>;
    expect(answer).toEqual({ data: [], count: 0, truncated: false });
  });

  it("default: no page option, no inputs, the cached list as in 0.15.0", () => {
    const tool = createListSitesTool({ prefix: "procore", site });
    expect(tool.inputSchema).toEqual({});
  });
});
