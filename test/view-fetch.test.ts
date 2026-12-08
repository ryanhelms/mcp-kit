import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { RequestTokenSource } from "../src/auth/tokenSource.js";
import { defineView, type AnyView } from "../src/apps/index.js";
import {
  buildCatalogIndex,
  cursorPagingParams,
  op,
  type ExecuteHooks,
} from "../src/catalog/index.js";
import {
  createPrimitives,
  createToolTable,
  decodeViewCursor,
  viewCatalogTools,
} from "../src/primitives/index.js";
import type { KitToolContext, VendorProfile } from "../src/primitives/types.js";
import type { AuditEntry } from "../src/util/audit.js";
import { bareServer, cleanupDirs, learningConfig } from "./helpers.js";

/*
 * The view-fetch proxy: <prefix>_view_fetch. One generated
 * app-only tool runs catalog GETs for exactly the endpoints a view declares,
 * as the caller, with the vendor's rate-limit budget on the result, an audit
 * entry per call and the UI budget with a cursor. <prefix>_call would let a
 * view read anything in the catalog; this lets it read what it declared.
 */

afterEach(() => cleanupDirs());

const INDEX = buildCatalogIndex([
  op({
    id: "issues.list",
    group: "issues",
    title: "List",
    method: "GET",
    path: "p/{project_id}/issues",
  }),
  op({
    id: "issues.get",
    group: "issues",
    title: "Get",
    method: "GET",
    path: "p/{project_id}/issues/{id}",
  }),
  op({ id: "users.list", group: "users", title: "Users", method: "GET", path: "users" }),
  op({
    id: "issues.update",
    group: "issues",
    title: "Update",
    method: "PATCH",
    path: "p/{project_id}/issues/{id}",
  }),
  op({
    id: "issues.delete",
    group: "issues",
    title: "Delete",
    method: "DELETE",
    path: "p/{project_id}/issues/{id}",
  }),
  // A read with a JSON body.
  op({
    id: "issues.search",
    group: "issues",
    title: "Search",
    method: "POST",
    path: "p/{project_id}/search",
    writes: false,
  }),
  // A read that pages in its body (Notion's data_sources.query).
  op({
    id: "issues.query",
    group: "issues",
    title: "Query",
    method: "POST",
    path: "p/{project_id}/query",
    writes: false,
    extraParams: cursorPagingParams({ in: "body" }),
  }),
]);

interface Ctx extends KitToolContext {
  upstream: Array<{
    url: string;
    method: string;
    token: string;
    query: Record<string, string | undefined>;
    body?: unknown;
  }>;
  audits: AuditEntry[];
  rows: number;
}

function profile(): VendorProfile<Ctx> {
  return {
    prefix: "acme",
    vendorLabel: "Acme",
    index: INDEX,
    contextSchema: { project_id: z.string().optional().describe("Project id.") },
    contextKeys: ["project_id"],
    rateLimitOf: (ctx) => ({ remaining: 25 - ctx.upstream.length, limit: 25 }),
    executeHooks: (ctx): ExecuteHooks => ({
      request: async (url, opts) => {
        ctx.upstream.push({
          url,
          method: opts.method,
          token: await ctx.auth.getAccessToken(),
          query: opts.query,
          ...(opts.body === undefined ? {} : { body: opts.body }),
        });
        if (url.includes("/issues/")) return { id: "7", title: "Leak", body: "x".repeat(50) };
        if (url.endsWith("/query")) {
          const second =
            (opts.body as { start_cursor?: string } | undefined)?.start_cursor === "c2";
          return second
            ? { results: [{ id: "b" }], next_cursor: null, has_more: false }
            : { results: [{ id: "a" }], next_cursor: "c2", has_more: true };
        }
        const results = Array.from({ length: ctx.rows }, (_, i) => ({
          id: String(i),
          title: `Issue ${i}`,
          text: "y".repeat(200),
        }));
        return { results, pagination: { limit: ctx.rows, offset: 0, totalResults: ctx.rows * 3 } };
      },
      naming: { prefix: "acme" },
      scopeKeys: new Set(["project_id"]),
    }),
    extraTools: [],
  };
}

const OUT = { type: "object", properties: { rows: { type: "array" } }, required: ["rows"] };
const HTML = { text: "<!doctype html><html><body></body></html>" };

const board = defineView<Ctx>({
  name: "acme_issue_board",
  title: "Issue board",
  description: "Open issues.",
  outputSchema: OUT,
  html: HTML,
  endpoints: ["issues.list", "issues.get"],
  writeEndpoints: ["issues.update", "issues.delete"],
  uiBudgetBytes: 4096,
  run: async () => ({ summary: "Board.", data: { rows: [] } }),
});

const people = defineView<Ctx>({
  name: "acme_people",
  title: "People",
  description: "People.",
  outputSchema: OUT,
  html: HTML,
  endpoints: ["users.list"],
  run: async () => ({ summary: "People.", data: { rows: [] } }),
});

const search = defineView<Ctx>({
  name: "acme_search",
  title: "Search",
  description: "Search issues.",
  outputSchema: OUT,
  html: HTML,
  endpoints: ["issues.search", "issues.query"],
  uiBudgetBytes: 4096,
  run: async () => ({ summary: "Search.", data: { rows: [] } }),
});

async function connected(opts: { writes?: boolean; views?: AnyView[]; rows?: number } = {}) {
  const p = profile();
  const table = createToolTable({
    tools: createPrimitives(p, { auditActor: async () => "tester" }),
    profile: p,
    auditActor: async () => "tester",
    views: opts.views ?? [board, people],
  });
  const ctx: Ctx = {
    config: {
      writesEnabled: opts.writes ?? false,
      samplingEnabled: false,
      learning: learningConfig(false),
      writesEnvVar: "ACME_MCP_ENABLE_WRITES",
    },
    auth: new RequestTokenSource("callers-own-token"),
    audit: (entry) => ctx.audits.push(entry),
    fetchImpl: fetch,
    upstream: [],
    audits: [],
    rows: opts.rows ?? 3,
  };
  const server = bareServer();
  table.register(server, ctx);
  const client = new Client({ name: "t", version: "0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  const tools = (await client.listTools()).tools;
  return { client, ctx, tools, byName: new Map(tools.map((t) => [t.name, t])) };
}

function text(res: unknown): string {
  return JSON.stringify((res as { content?: unknown }).content);
}

describe("createToolTable with views", () => {
  it("registers the views next to the vendor tools, through the same table", async () => {
    const { byName } = await connected();
    expect(byName.has("acme_call")).toBe(true);
    expect(byName.get("acme_issue_board")?._meta?.ui).toMatchObject({
      resourceUri: "ui://acme/issue_board/v1",
    });
  });

  it("refuses at construction a view whose name collides with a vendor tool", () => {
    const p = profile();
    expect(() =>
      createToolTable({
        tools: createPrimitives(p, { auditActor: async () => "t" }),
        profile: p,
        auditActor: async () => "t",
        views: [defineView({ ...board, name: "acme_call", endpoints: [], writeEndpoints: [] })],
      }),
    ).toThrow(/unique-name/);
  });

  it("refuses at construction a view that declares an endpoint the catalog lacks", () => {
    const p = profile();
    expect(() =>
      createToolTable({
        tools: createPrimitives(p, { auditActor: async () => "t" }),
        profile: p,
        auditActor: async () => "t",
        views: [defineView({ ...board, endpoints: ["issues.nope"] })],
      }),
    ).toThrow(/endpoints/);
  });
});

describe("<prefix>_view_fetch", () => {
  it("is app-only: hidden from the model, read-only, and declares its output", async () => {
    const { byName } = await connected();
    const tool = byName.get("acme_view_fetch");
    expect(tool?._meta?.ui).toEqual({ visibility: ["app"] });
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(tool?.outputSchema).toMatchObject({ type: "object" });
  });

  it("runs a declared GET as the caller, with the rate limit and an audit entry", async () => {
    const { client, ctx } = await connected();
    const res = await client.callTool({
      name: "acme_view_fetch",
      arguments: {
        view: "acme_issue_board",
        endpoint_id: "issues.list",
        args: { project_id: "p1" },
      },
    });
    expect(res.isError).toBeFalsy();
    expect(ctx.upstream).toEqual([
      expect.objectContaining({ url: "p/p1/issues", method: "GET", token: "callers-own-token" }),
    ]);
    expect(res._meta?.rateLimit).toEqual({ remaining: 24, limit: 25 });
    expect(ctx.audits).toEqual([
      expect.objectContaining({
        tool: "acme_view_fetch",
        actor: "tester",
        params: expect.objectContaining({
          view: "acme_issue_board",
          endpoint_id: "issues.list",
          method: "GET",
          origin: "app",
        }),
      }),
    ]);
    const data = res.structuredContent as {
      endpoint_id: string;
      data: unknown[];
      truncated: boolean;
    };
    expect(data.endpoint_id).toBe("issues.list");
    expect(data.data).toHaveLength(3);
    expect(data.truncated).toBe(false);
  });

  it("refuses an endpoint the view did not declare, even one another view declared", async () => {
    const { client, ctx } = await connected();
    for (const endpoint_id of ["users.list", "issues.update"]) {
      const res = await client.callTool({
        name: "acme_view_fetch",
        arguments: { view: "acme_issue_board", endpoint_id },
      });
      expect(res.isError, endpoint_id).toBe(true);
      expect(text(res)).toMatch(/not declared/);
    }
    expect(ctx.upstream).toEqual([]);
    expect(ctx.audits).toEqual([]);
  });

  it("refuses an unknown view", async () => {
    const { client, ctx } = await connected();
    const res = await client.callTool({
      name: "acme_view_fetch",
      arguments: { view: "acme_nope", endpoint_id: "issues.list" },
    });
    expect(res.isError).toBe(true);
    expect(ctx.upstream).toEqual([]);
  });

  it("returns a full record for a declared *.get (detail read)", async () => {
    const { client } = await connected();
    const res = await client.callTool({
      name: "acme_view_fetch",
      arguments: {
        view: "acme_issue_board",
        endpoint_id: "issues.get",
        args: { project_id: "p", id: "7" },
      },
    });
    expect((res.structuredContent as { data: { title: string } }).data.title).toBe("Leak");
  });

  it("cuts rows at the view's UI budget, and the cursor fetches the rest of the page", async () => {
    const { client, ctx } = await connected({ rows: 60 });
    const first = await client.callTool({
      name: "acme_view_fetch",
      arguments: {
        view: "acme_issue_board",
        endpoint_id: "issues.list",
        args: { project_id: "p" },
      },
    });
    const a = first.structuredContent as {
      data: Array<{ id: string }>;
      truncated: boolean;
      nextCursor?: string;
      upstreamNextCursor?: string;
    };
    expect(Buffer.byteLength(JSON.stringify(a))).toBeLessThanOrEqual(4096);
    expect(a.truncated).toBe(true);
    expect(a.nextCursor).toEqual(expect.any(String));
    // The vendor said more pages exist upstream; that token is passed through.
    expect(a.upstreamNextCursor).toEqual(expect.any(String));
    const second = await client.callTool({
      name: "acme_view_fetch",
      arguments: { view: "acme_issue_board", cursor: a.nextCursor },
    });
    const b = second.structuredContent as { data: Array<{ id: string }> };
    expect(b.data[0]?.id).toBe(String(a.data.length));
    // Same upstream request again, now skipping the rows already shown.
    expect(ctx.upstream.map((u) => u.url)).toEqual(["p/p/issues", "p/p/issues"]);
  });

  it("re-checks a cursor's endpoint: a forged cursor cannot reach an undeclared one", async () => {
    const { client, ctx } = await connected();
    const forged = Buffer.from(JSON.stringify({ v: 1, e: "users.list", a: {}, s: 0 })).toString(
      "base64url",
    );
    const res = await client.callTool({
      name: "acme_view_fetch",
      arguments: { view: "acme_issue_board", cursor: forged },
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/not declared/);
    const junk = await client.callTool({
      name: "acme_view_fetch",
      arguments: { view: "acme_issue_board", cursor: "not-a-cursor" },
    });
    expect(junk.isError).toBe(true);
    expect(ctx.upstream).toEqual([]);
  });

  it("refuses a cursor of another version or shape, whatever it points at", () => {
    const enc = (c: unknown) => Buffer.from(JSON.stringify(c)).toString("base64url");
    const good = { v: 1, e: "issues.list", a: { project_id: "p" }, s: 0 };
    expect(decodeViewCursor(enc(good))).toEqual({ e: "issues.list", a: { project_id: "p" }, s: 0 });
    for (const bad of [
      { ...good, v: 2 },
      { ...good, s: -1 },
      { ...good, s: 1.5 },
      { ...good, a: { project_id: 7 } },
      { ...good, a: ["p"] },
      { ...good, e: 3 },
    ]) {
      expect(() => decodeViewCursor(enc(bad)), JSON.stringify(bad)).toThrow(/Invalid cursor/);
    }
    expect(() => decodeViewCursor("x".repeat(5000))).toThrow(/Invalid cursor/);
  });

  it("refuses a write even if a view smuggled one into its read endpoints (defence in depth)", async () => {
    // registerAll's invariants refuse this view at construction; the tool
    // itself must refuse it too, so building the tools another way is no way round.
    const smuggler = defineView<Ctx>({ ...board, endpoints: ["issues.update"] });
    const fetch = viewCatalogTools(profile(), [smuggler], { auditActor: async () => "t" }).find(
      (t) => t.name === "acme_view_fetch",
    );
    const ctx = { audit: async () => {}, upstream: [] } as unknown as Ctx;
    await expect(
      fetch!.run({ view: "acme_issue_board", endpoint_id: "issues.update" }, ctx, {
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/only reads/);
    expect(ctx.upstream).toEqual([]);
  });

  it("is not generated when no view declares an endpoint", async () => {
    const plain = defineView<Ctx>({ ...people, endpoints: [] });
    const { byName } = await connected({ views: [plain] });
    expect(byName.has("acme_view_fetch")).toBe(false);
    expect(byName.has("acme_view_write")).toBe(false);
  });
});

describe("<prefix>_view_write", () => {
  it("is absent while writes are off", async () => {
    const { byName, client, ctx } = await connected({ writes: false });
    expect(byName.has("acme_view_write")).toBe(false);
    const res = await client.callTool({
      name: "acme_view_write",
      arguments: {
        view: "acme_issue_board",
        endpoint_id: "issues.update",
        args: { project_id: "p", id: "1" },
      },
    });
    expect(res.isError).toBe(true);
    expect(ctx.upstream).toEqual([]);
  });

  it("with writes on: [WRITE], app-only listed explicitly, audited before it runs", async () => {
    const { byName, client, ctx } = await connected({ writes: true });
    const tool = byName.get("acme_view_write");
    expect(tool?.description?.startsWith("[WRITE]")).toBe(true);
    expect(tool?._meta?.ui).toEqual({ visibility: ["app"] });
    expect(tool?.annotations?.readOnlyHint).toBe(false);
    const res = await client.callTool({
      name: "acme_view_write",
      arguments: {
        view: "acme_issue_board",
        endpoint_id: "issues.update",
        args: { project_id: "p", id: "1" },
        body: { status: "closed" },
      },
    });
    expect(res.isError).toBeFalsy();
    expect(ctx.audits).toEqual([
      expect.objectContaining({
        tool: "acme_view_write",
        projectId: "p",
        params: expect.objectContaining({
          endpoint_id: "issues.update",
          method: "PATCH",
          view: "acme_issue_board",
          origin: "app",
        }),
      }),
    ]);
    expect(ctx.upstream).toEqual([
      expect.objectContaining({ method: "PATCH", url: "p/p/issues/1", body: { status: "closed" } }),
    ]);
  });

  it("refuses a write the view did not declare, and a DELETE without confirm", async () => {
    const { client, ctx } = await connected({ writes: true, views: [people, board] });
    const undeclared = await client.callTool({
      name: "acme_view_write",
      arguments: {
        view: "acme_people",
        endpoint_id: "issues.update",
        args: { project_id: "p", id: "1" },
      },
    });
    expect(undeclared.isError).toBe(true);
    const unconfirmed = await client.callTool({
      name: "acme_view_write",
      arguments: {
        view: "acme_issue_board",
        endpoint_id: "issues.delete",
        args: { project_id: "p", id: "1" },
      },
    });
    expect(unconfirmed.isError).toBe(true);
    expect(text(unconfirmed)).toMatch(/confirm=true/);
    expect(ctx.upstream).toEqual([]);
    expect(ctx.audits).toEqual([]);
  });

  it("refuses the write when the audit cannot be written", async () => {
    const { client, ctx } = await connected({ writes: true });
    ctx.audit = () => {
      throw new Error("disk full");
    };
    const res = await client.callTool({
      name: "acme_view_write",
      arguments: {
        view: "acme_issue_board",
        endpoint_id: "issues.update",
        args: { project_id: "p", id: "1" },
      },
    });
    expect(res.isError).toBe(true);
    expect(ctx.upstream).toEqual([]);
  });
});

describe("<prefix>_view_fetch with a read that takes a body", () => {
  it("runs a declared writes:false POST with its body, audited as a read", async () => {
    const { client, ctx } = await connected({ views: [board, search] });
    const res = await client.callTool({
      name: "acme_view_fetch",
      arguments: {
        view: "acme_search",
        endpoint_id: "issues.search",
        args: { project_id: "p1" },
        body: { query: "leak" },
      },
    });
    expect(res.isError, text(res)).toBeFalsy();
    expect(ctx.upstream).toEqual([
      expect.objectContaining({ url: "p/p1/search", method: "POST", body: { query: "leak" } }),
    ]);
    expect(ctx.audits).toEqual([
      expect.objectContaining({
        tool: "acme_view_fetch",
        params: expect.objectContaining({ endpoint_id: "issues.search", method: "POST" }),
      }),
    ]);
  });

  it("refuses a body on a declared GET", async () => {
    const { client, ctx } = await connected({ views: [board, search] });
    const res = await client.callTool({
      name: "acme_view_fetch",
      arguments: {
        view: "acme_issue_board",
        endpoint_id: "issues.list",
        args: { project_id: "p1" },
        body: { query: "leak" },
      },
    });
    expect(res.isError).toBe(true);
    expect(ctx.upstream).toEqual([]);
  });

  it("carries the body in its cursor, so the rest of the page is the same search", async () => {
    const { client, ctx } = await connected({ views: [board, search], rows: 60 });
    const first = await client.callTool({
      name: "acme_view_fetch",
      arguments: {
        view: "acme_search",
        endpoint_id: "issues.search",
        args: { project_id: "p" },
        body: { query: "leak" },
      },
    });
    const a = first.structuredContent as { nextCursor?: string; data: unknown[] };
    expect(a.nextCursor).toEqual(expect.any(String));
    const second = await client.callTool({
      name: "acme_view_fetch",
      arguments: { view: "acme_search", cursor: a.nextCursor },
    });
    expect(second.isError, text(second)).toBeFalsy();
    expect(ctx.upstream.map((u) => u.body)).toEqual([{ query: "leak" }, { query: "leak" }]);
  });

  it("refuses a cursor whose body is not an object", () => {
    const enc = (c: unknown) => Buffer.from(JSON.stringify(c)).toString("base64url");
    const good = { v: 1, e: "issues.search", a: {}, s: 0, b: { query: "x" } };
    expect(decodeViewCursor(enc(good))).toEqual({
      e: "issues.search",
      a: {},
      s: 0,
      b: { query: "x" },
    });
    for (const b of ["x", ["x"], null, 3]) {
      expect(() => decodeViewCursor(enc({ ...good, b })), JSON.stringify(b)).toThrow(
        /Invalid cursor/,
      );
    }
  });
});

describe("<prefix>_view_fetch names where a body cursor goes", () => {
  it("reports upstreamCursorParam and upstreamCursorIn for a cursorPagingParams({ in: 'body' }) op", async () => {
    const { client, ctx } = await connected({ views: [board, search] });
    const call = (body: Record<string, unknown>) =>
      client.callTool({
        name: "acme_view_fetch",
        arguments: {
          view: "acme_search",
          endpoint_id: "issues.query",
          args: { project_id: "p" },
          body,
        },
      });
    const first = await call({ filter: "open" });
    expect(first.isError, text(first)).toBeFalsy();
    expect(first.structuredContent).toMatchObject({
      upstreamNextCursor: "c2",
      upstreamCursorParam: "start_cursor",
      upstreamCursorIn: "body",
    });
    // Page two: the cursor in the body, beside the first page's body.
    const second = await call({ filter: "open", start_cursor: "c2" });
    expect(second.structuredContent).toMatchObject({ data: [{ id: "b" }] });
    expect(second.structuredContent).not.toHaveProperty("upstreamCursorParam");
    expect(ctx.upstream.map((u) => u.body)).toEqual([
      { filter: "open" },
      { filter: "open", start_cursor: "c2" },
    ]);
  });

  it("names nothing for an op with no paginator and no cursor param", async () => {
    const { client } = await connected({ views: [board, search] });
    const res = await client.callTool({
      name: "acme_view_fetch",
      arguments: {
        view: "acme_issue_board",
        endpoint_id: "issues.list",
        args: { project_id: "p" },
      },
    });
    expect(res.structuredContent).not.toHaveProperty("upstreamCursorParam");
  });
});
