// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { CALLING_VIEW_ARG_META_KEY } from "../src/apps/contract/index.js";
import { defineView } from "../src/apps/index.js";
import { RequestTokenSource } from "../src/auth/tokenSource.js";
import { buildCatalogIndex, op, type ExecuteHooks } from "../src/catalog/index.js";
import { createPrimitives, createToolTable } from "../src/primitives/index.js";
import type { KitToolContext, VendorProfile } from "../src/primitives/types.js";
import { linkedFakeHost, type FakeHostOptions } from "../src/testing/host.js";
import { connectView, type ConnectedView } from "../src/view/index.js";
import { bareServer, cleanupDirs, learningConfig } from "./helpers.js";

/*
 * A view in the fake host, talking to a real kit server.
 *
 * One <prefix>_view_fetch (and one <prefix>_view_write) serves every view of
 * a server, and `view` names the view whose declared endpoints apply. The
 * view sends that name, so on its own it is the view's claim, and a script
 * injected into one view could name another to reach that view's endpoints.
 * The tools carry CALLING_VIEW_ARG_META_KEY, and a host that knows which
 * frame made the call overwrites the argument. The fake host does, as the
 * real host's app frame must.
 *
 * tsconfig.view-server.json type-checks this file: Bundler resolution for
 * ext-apps, DOM for the view and Node for the server.
 */

const INDEX = buildCatalogIndex([
  op({
    id: "issues.list",
    group: "issues",
    title: "List",
    method: "GET",
    path: "p/{project_id}/issues",
  }),
  op({
    id: "issues.update",
    group: "issues",
    title: "Update",
    method: "PATCH",
    path: "p/{project_id}/issues/{id}",
  }),
  op({ id: "users.list", group: "users", title: "Users", method: "GET", path: "users" }),
  op({ id: "users.update", group: "users", title: "Update", method: "PATCH", path: "users/{id}" }),
]);

interface Ctx extends KitToolContext {
  upstream: string[];
}

const profile: VendorProfile<Ctx> = {
  prefix: "acme",
  vendorLabel: "Acme",
  index: INDEX,
  contextSchema: { project_id: z.string().optional().describe("Project id.") },
  contextKeys: ["project_id"],
  executeHooks: (ctx): ExecuteHooks => ({
    request: async (url, opts) => {
      ctx.upstream.push(`${opts.method} ${url}`);
      return { results: [{ id: "1", title: "Leak" }] };
    },
    naming: { prefix: "acme" },
    scopeKeys: new Set(["project_id"]),
  }),
  extraTools: [],
};

const OUT = { type: "object", properties: { rows: { type: "array" } }, required: ["rows"] };
const HTML = { text: "<!doctype html><html><body></body></html>" };

const board = defineView<Ctx>({
  name: "acme_issue_board",
  title: "Issue board",
  description: "Open issues.",
  outputSchema: OUT,
  html: HTML,
  endpoints: ["issues.list"],
  writeEndpoints: ["issues.update"],
  run: async () => ({ summary: "Board.", data: { rows: [] } }),
});

const people = defineView<Ctx>({
  name: "acme_people",
  title: "People",
  description: "People.",
  outputSchema: OUT,
  html: HTML,
  endpoints: ["users.list"],
  writeEndpoints: ["users.update"],
  run: async () => ({ summary: "People.", data: { rows: [] } }),
});

const open: ConnectedView[] = [];
afterEach(async () => {
  for (const v of open.splice(0)) await v.close();
  cleanupDirs();
});

/** A real server with both views, and a client the fake host forwards app calls to. */
async function serve() {
  const table = createToolTable({
    tools: createPrimitives(profile, { auditActor: async () => "tester" }),
    profile,
    auditActor: async () => "tester",
    views: [board, people],
  });
  const ctx: Ctx = {
    config: {
      writesEnabled: true,
      samplingEnabled: false,
      learning: learningConfig(false),
      writesEnvVar: "ACME_MCP_ENABLE_WRITES",
    },
    auth: new RequestTokenSource("callers-own-token"),
    audit: () => {},
    fetchImpl: fetch,
    upstream: [],
  };
  const server = bareServer();
  table.register(server, ctx);
  const client = new Client({ name: "host", version: "0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  const { tools } = await client.listTools();
  return { client, ctx, tools };
}

/** A view that claims `claims`, in a fake host drawing `callingView`'s frame. */
async function frame(claims: string, host: Pick<FakeHostOptions, "callingView">) {
  const { client, ctx, tools } = await serve();
  const forward = (name: string) => (args: Record<string, unknown>) =>
    client.callTool({ name, arguments: args }) as Promise<CallToolResult>;
  const linked = linkedFakeHost({
    ...host,
    tools,
    handlers: {
      acme_view_fetch: forward("acme_view_fetch"),
      acme_view_write: forward("acme_view_write"),
    },
  });
  const view = connectView({
    name: "acme-view",
    version: "1.0.0",
    prefix: "acme",
    view: claims,
    transport: linked.viewTransport,
    autoResize: false,
    theme: false,
  });
  open.push(view);
  await Promise.all([view.ready, linked.host.initialized]);
  return { view, host: linked.host, ctx, tools };
}

describe("the calling view, named by the host", () => {
  it("is asked for by both generated app tools, on their view argument", async () => {
    const { tools } = await serve();
    for (const name of ["acme_view_fetch", "acme_view_write"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?._meta?.[CALLING_VIEW_ARG_META_KEY], name).toBe("view");
      expect(tool?.inputSchema.properties, name).toHaveProperty("view");
    }
  });

  it("replaces a view's claim to be another view, so it cannot read that view's endpoints", async () => {
    const { view, host, ctx } = await frame("acme_people", { callingView: "acme_issue_board" });
    await expect(view.fetch({ endpoint_id: "users.list" })).rejects.toThrow(
      /not declared by view acme_issue_board/,
    );
    expect(host.calls.map((c) => c.arguments.view)).toEqual(["acme_issue_board"]);
    expect(ctx.upstream).toEqual([]);
  });

  it("still lets the view read its own endpoints, whatever name it sent", async () => {
    const { view, ctx } = await frame("acme_people", { callingView: "acme_issue_board" });
    const page = await view.fetch({ endpoint_id: "issues.list", args: { project_id: "p1" } });
    expect(page).toMatchObject({ endpoint_id: "issues.list", data: [{ id: "1", title: "Leak" }] });
    expect(ctx.upstream).toEqual(["GET p/p1/issues"]);
  });

  it("replaces the claim on a write too, so a view cannot run another view's write", async () => {
    const { view, host, ctx } = await frame("acme_issue_board", { callingView: "acme_people" });
    const result = await view.callTool("acme_view_write", {
      view: "acme_issue_board",
      endpoint_id: "issues.update",
      args: { project_id: "p1", id: "7" },
      body: { title: "Changed" },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/not declared by view acme_people/);
    expect(host.calls.map((c) => c.arguments.view)).toEqual(["acme_people"]);
    expect(ctx.upstream).toEqual([]);
  });

  it("is refused by a fake host that was not told which view it draws", async () => {
    const { view, host, ctx } = await frame("acme_people", {});
    await expect(view.fetch({ endpoint_id: "users.list" })).rejects.toThrow(/callingView/);
    expect(host.calls).toEqual([]);
    expect(ctx.upstream).toEqual([]);
  });
});
