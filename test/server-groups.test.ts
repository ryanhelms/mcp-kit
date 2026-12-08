import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clientRequestHooks,
  createSiteContext,
  op,
  tokenPaginator,
  type SiteBinding,
} from "../src/catalog/index.js";
import { VendorClient } from "../src/client/vendorClient.js";
import { createPrimitives, createToolTable, type KitToolContext } from "../src/primitives/index.js";
import { createKitServer } from "../src/server/index.js";
import {
  callTool,
  callToolExpectError,
  connectedClient,
  fakeFetch,
  type FakeFetchCall,
} from "../src/testing/index.js";
import { loadServerEnv, setLogLevel } from "../src/util/index.js";
import { acmeProfile, type AcmeCtx, type Upstream } from "./helpers.js";

setLogLevel("error");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Ctx extends KitToolContext {
  site?: SiteBinding | undefined;
}

describe("createKitServer with catalog groups and a site", () => {
  const calls: FakeFetchCall[] = [];
  const fetchImpl = fakeFetch(
    {
      "/oauth/token/accessible-resources": (_url, init) => {
        const auth = new Headers(init?.headers).get("authorization");
        return auth === "Bearer one-site"
          ? [{ id: "c-1", name: "alpha", url: "https://alpha.atlassian.net" }]
          : [
              { id: "c-1", name: "alpha", url: "https://alpha.atlassian.net" },
              { id: "c-2", name: "beta", url: "https://beta.atlassian.net" },
            ];
      },
      "/rest/api/3/search/jql": () => ({ issues: [{ key: "A-1" }], nextPageToken: "t2" }),
      "/wiki/api/v2/pages": () => ({ results: [{ id: "p1" }] }),
    },
    calls,
  );
  const site = createSiteContext({
    pathParam: "cloudId",
    resolve: async ({ auth }) => {
      const client = new VendorClient({
        vendorLabel: "Atlassian",
        baseUrl: "https://api.atlassian.com",
        auth,
        fetchImpl,
      });
      return client.request("/oauth/token/accessible-resources");
    },
  });

  const server = () => {
    const dir = mkdtempSync(join(tmpdir(), "kit-groups-"));
    dirs.push(dir);
    return createKitServer<Ctx>({
      name: "atl-mcp",
      version: "0.0.0",
      env: loadServerEnv({
        prefix: "ATL_MCP",
        toolPrefix: "atl",
        appDirName: ".atl",
        env: { ATL_MCP_TRANSPORT: "http" },
      }),
      appDir: dir,
      audit: () => undefined,
      fetchImpl,
      groups: [
        {
          name: "jira",
          basePath: "/ex/jira/{cloudId}",
          ops: [
            op({
              id: "jira.search.jql",
              group: "jira.search",
              title: "Search",
              method: "GET",
              path: "/rest/api/3/search/jql",
            }),
          ],
          paginator: tokenPaginator({ items: "issues" }),
        },
        {
          name: "confluence",
          basePath: "/ex/confluence/{cloudId}",
          ops: [
            op({
              id: "confluence.pages.list",
              group: "confluence-pages",
              title: "Pages",
              method: "GET",
              path: "/wiki/api/v2/pages",
            }),
          ],
        },
      ],
      site,
      // A context builder that drops base.site: the kit must still bind it.
      context: ({ site: _dropped, ...base }) => ({ ...base }),
      table: ({ catalog, siteTools }) => {
        const profile = {
          prefix: "atl",
          vendorLabel: "Atlassian",
          index: catalog!,
          contextSchema: { ...site.contextSchema },
          contextKeys: [site.key],
          executeHooks: (ctx: Ctx) => {
            const client = new VendorClient({
              vendorLabel: "Atlassian",
              baseUrl: "https://api.atlassian.com",
              auth: ctx.auth,
              fetchImpl: ctx.fetchImpl,
            });
            return {
              ...clientRequestHooks(client),
              // No site here: createKitServer binds the caller's site itself.
              naming: { prefix: "atl" },
            };
          },
          extraTools: siteTools,
        };
        return createToolTable<Ctx>({
          tools: createPrimitives(profile, { auditActor: async () => "t" }),
          profile,
          auditActor: async () => "t",
        });
      },
    });
  };

  it("builds one catalog over both groups and a list_sites tool", async () => {
    const kit = server();
    expect(kit.catalog?.all.map((o) => o.id)).toEqual(["jira.search.jql", "confluence.pages.list"]);
    const client = await connectedClient(
      kit.buildServer({ bearerToken: "two-sites", requestId: "r" }),
    );
    const sites = await callTool(client, "atl_list_sites");
    expect((sites.data as { id: string }[]).map((s) => s.id)).toEqual(["c-1", "c-2"]);
  });

  it("routes each group to its base path with the caller's site", async () => {
    calls.length = 0;
    const kit = server();
    const one = await connectedClient(
      kit.buildServer({ bearerToken: "one-site", requestId: "r1" }),
    );
    const jira = await callTool(one, "atl_call", { endpoint_id: "jira.search.jql" });
    expect(jira.nextCursor).toBe("t2");
    const two = await connectedClient(
      kit.buildServer({ bearerToken: "two-sites", requestId: "r2" }),
    );
    expect(
      await callToolExpectError(two, "atl_call", { endpoint_id: "confluence.pages.list" }),
    ).toMatch(/2 sites/);
    await callTool(two, "atl_call", { endpoint_id: "confluence.pages.list", site: "beta" });
    expect(
      await callToolExpectError(two, "atl_call", {
        endpoint_id: "confluence.pages.list",
        site: "c-9",
      }),
    ).toMatch(/not one this caller can reach/);
    expect(calls.map((c) => c.url).filter((u) => !u.includes("accessible-resources"))).toEqual([
      "https://api.atlassian.com/ex/jira/c-1/rest/api/3/search/jql",
      "https://api.atlassian.com/ex/confluence/c-2/wiki/api/v2/pages",
    ]);
  });

  it("a server with one catalog, no groups and no site runs a request as in 0.9", async () => {
    const upstream: Upstream[] = [];
    const kit = createKitServer<AcmeCtx>({
      name: "plain",
      version: "0",
      env: loadServerEnv({
        prefix: "P_MCP",
        toolPrefix: "acme",
        appDirName: ".p",
        env: { P_MCP_TRANSPORT: "http" },
      }),
      appDir: mkdtempSync(join(tmpdir(), "kit-plain-")),
      audit: () => undefined,
      context: (base) => {
        expect(base.site).toBeUndefined();
        return { ...base, upstream };
      },
      table: createToolTable<AcmeCtx>({
        tools: createPrimitives(acmeProfile(), { auditActor: async () => "t" }),
        profile: acmeProfile(),
        auditActor: async () => "t",
      }),
    });
    expect(kit.catalog).toBeUndefined();
    expect(kit.site).toBeUndefined();
    const client = await connectedClient(
      kit.buildServer({ bearerToken: "caller", requestId: "r" }),
    );
    const env = await callTool(client, "acme_call", {
      endpoint_id: "issues.list",
      project_id: "p-1",
      args: { status: "open" },
    });
    expect(env).toMatchObject({ data: [{ id: 1 }], count: 1, total: 1 });
    expect(upstream).toEqual([{ url: "projects/p-1/issues", method: "GET", token: "caller" }]);
  });
});
