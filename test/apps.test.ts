import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as z from "zod/v4";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  VIEW_META_KEY,
  MCP_APP_MIME_TYPE,
  MODEL_BUDGET_BYTES,
  defineView,
  prepareViews,
  registerViews,
  type ViewDefinition,
} from "../src/apps/index.js";

/*
 * registerViews on any McpServer. Many
 * servers are not ToolTable servers, so this layer stands on
 * its own: a view is a model tool, its ui:// resource and its app tools.
 */

export const HTML = "<!doctype html><html><head><title>Board</title></head><body></body></html>";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ROWS_SCHEMA = {
  type: "object",
  properties: {
    rows: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, title: { type: "string" } },
        required: ["id", "title"],
      },
    },
  },
  required: ["rows"],
} as const;

interface Ctx {
  calls: string[];
}

function board(overrides: Partial<ViewDefinition<Ctx>> = {}): ViewDefinition<Ctx> {
  return defineView<Ctx>({
    name: "acme_issue_board",
    title: "Issue board",
    description: "Open issues on one project, grouped by status.",
    inputSchema: {
      type: "object",
      properties: { project_id: { type: "string", description: "Project id." } },
      required: ["project_id"],
    },
    outputSchema: ROWS_SCHEMA,
    html: { text: HTML },
    rowsKey: "rows",
    run: async (args, ctx) => {
      ctx.calls.push(`run:${String(args.project_id)}`);
      return {
        summary: `2 open issues on ${String(args.project_id)}.`,
        data: {
          rows: [
            { id: "1", title: "Leak" },
            { id: "2", title: "Crack" },
          ],
        },
      };
    },
    appTools: [
      {
        name: "acme_issue_board_page",
        description: "Next page of the issue board.",
        inputSchema: { type: "object", properties: { cursor: { type: "string" } } },
        run: async () => ({
          summary: "1 more issue.",
          data: { rows: [{ id: "3", title: "Rust" }] },
        }),
      },
      {
        name: "acme_issue_close",
        description: "[WRITE] Close one issue.",
        write: true,
        inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        run: async (args, ctx) => {
          ctx.calls.push(`close:${String(args.id)}`);
          return { summary: `Closed ${String(args.id)}.`, data: { id: args.id } };
        },
      },
    ],
    ...overrides,
  });
}

async function connect(server: McpServer) {
  const client = new Client({ name: "t", version: "0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return client;
}

async function served(
  views: ViewDefinition<Ctx>[],
  opts: { writesEnabled?: boolean; ctx?: Ctx; rateLimit?: unknown } = {},
) {
  const server = new McpServer({ name: "acme", version: "1.0.0" });
  const ctx = opts.ctx ?? { calls: [] };
  registerViews(server, views, {
    prefix: "acme",
    writesEnabled: opts.writesEnabled ?? false,
    context: ctx,
    ...(opts.rateLimit === undefined ? {} : { rateLimitOf: () => opts.rateLimit }),
  });
  const client = await connect(server);
  const tools = (await client.listTools()).tools;
  return { client, ctx, tools, byName: new Map(tools.map((t) => [t.name, t])) };
}

describe("registerViews: the model tool", () => {
  it("points at a versioned ui:// URI, declares visibility, outputSchema and read-only", async () => {
    const { byName } = await served([board()]);
    const tool = byName.get("acme_issue_board");
    expect(tool?._meta?.ui).toEqual({
      resourceUri: "ui://acme/issue_board/v1",
      visibility: ["model", "app"],
    });
    // ext-apps' own helper writes the legacy flat key too, for older hosts.
    expect(tool?._meta?.["ui/resourceUri"]).toBe("ui://acme/issue_board/v1");
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(tool?.outputSchema).toMatchObject({ type: "object", required: ["rows"] });
  });

  it("lists a JSON Schema input exactly as declared, so zod 3 servers can hand it over", async () => {
    const { byName } = await served([board()]);
    expect(byName.get("acme_issue_board")?.inputSchema).toMatchObject({
      type: "object",
      properties: { project_id: { type: "string", description: "Project id." } },
      required: ["project_id"],
    });
  });

  it("validates JSON Schema input at the boundary", async () => {
    const { client, ctx } = await served([board()]);
    const bad = await client.callTool({ name: "acme_issue_board", arguments: { project_id: 7 } });
    expect(bad.isError).toBe(true);
    expect(JSON.stringify(bad.content)).toMatch(/project_id/);
    expect(ctx.calls).toEqual([]);
  });

  it("accepts a zod 4 schema as well", async () => {
    const view = board({
      inputSchema: { project_id: z.string() },
      outputSchema: z.object({ rows: z.array(z.object({ id: z.string(), title: z.string() })) }),
    });
    const { client, byName } = await served([view]);
    expect(byName.get("acme_issue_board")?.inputSchema).toMatchObject({
      properties: { project_id: { type: "string" } },
    });
    const ok = await client.callTool({ name: "acme_issue_board", arguments: { project_id: "p" } });
    expect(ok.isError).toBeFalsy();
  });

  it("refuses a zod 3 schema with a message saying what to pass instead", () => {
    const zod3Like = { _def: { typeName: "ZodObject" }, parse: () => ({}) };
    expect(() =>
      prepareViews([board({ inputSchema: zod3Like as never })], { prefix: "acme" }),
    ).toThrow(/zod 3.*JSON Schema/);
  });

  it("returns the summary as the only text, and the data as structuredContent", async () => {
    const { client } = await served([board()]);
    const res = await client.callTool({
      name: "acme_issue_board",
      arguments: { project_id: "p1" },
    });
    expect(res.content).toEqual([{ type: "text", text: "2 open issues on p1." }]);
    expect(res.structuredContent).toEqual({
      rows: [
        { id: "1", title: "Leak" },
        { id: "2", title: "Crack" },
      ],
    });
  });

  it("passes the vendor's rate-limit budget through on the result's _meta", async () => {
    const { client } = await served([board()], { rateLimit: { remaining: 3, limit: 25 } });
    const res = await client.callTool({ name: "acme_issue_board", arguments: { project_id: "p" } });
    expect(res._meta?.rateLimit).toEqual({ remaining: 3, limit: 25 });
  });

  it("merges the raw _meta escape hatch without letting it move the resourceUri", async () => {
    const { byName } = await served([
      board({
        meta: {
          "com.example/flag": true,
          ui: { resourceUri: "ui://elsewhere/x/v9", visibility: ["model"] },
        },
      }),
    ]);
    const meta = byName.get("acme_issue_board")?._meta;
    expect(meta?.["com.example/flag"]).toBe(true);
    expect(meta?.ui).toEqual({ resourceUri: "ui://acme/issue_board/v1", visibility: ["model"] });
  });
});

describe("registerViews: the summary and the data budgets (dual budget)", () => {
  it("fails the call when a run returns an empty summary: the text fallback is mandatory", async () => {
    const { client } = await served([
      board({ run: async () => ({ summary: "  ", data: { rows: [] } }) }),
    ]);
    const res = await client.callTool({ name: "acme_issue_board", arguments: { project_id: "p" } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toMatch(/summary/);
  });

  it("keeps the summary inside the 8 KB model budget", async () => {
    const { client } = await served([
      board({ run: async () => ({ summary: "é".repeat(9000), data: { rows: [] } }) }),
    ]);
    const res = await client.callTool({ name: "acme_issue_board", arguments: { project_id: "p" } });
    const text = (res.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(MODEL_BUDGET_BYTES);
    expect(text.endsWith("…")).toBe(true);
    expect(res._meta?.summaryTruncated).toBe(true);
  });

  it("cuts rows to the UI budget and hands back a cursor for the rest", async () => {
    const rows = Array.from({ length: 400 }, (_, i) => ({ id: String(i), title: "x".repeat(100) }));
    const { client } = await served([
      board({
        uiBudgetBytes: 4096,
        run: async () => ({
          summary: "400 issues.",
          data: { rows },
          cursorAfter: (kept: number) => `offset:${kept}`,
        }),
      }),
    ]);
    const res = await client.callTool({ name: "acme_issue_board", arguments: { project_id: "p" } });
    const data = res.structuredContent as { rows: unknown[] };
    expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThanOrEqual(4096);
    expect(data.rows.length).toBeGreaterThan(0);
    expect(data.rows.length).toBeLessThan(400);
    expect(res._meta?.truncated).toBe(true);
    expect(res._meta?.nextCursor).toBe(`offset:${data.rows.length}`);
    // The model's text is untouched by the UI budget.
    expect(res.content).toEqual([{ type: "text", text: "400 issues." }]);
  });

  it("fails clearly when data is over the UI budget and has no rows to cut", async () => {
    const { client } = await served([
      board({
        rowsKey: undefined,
        uiBudgetBytes: 1024,
        run: async () => ({
          summary: "Big.",
          data: {
            rows: Array.from({ length: 50 }, (_, i) => ({ id: String(i), title: "y".repeat(50) })),
          },
        }),
      }),
    ]);
    const res = await client.callTool({ name: "acme_issue_board", arguments: { project_id: "p" } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toMatch(/UI budget/);
  });

  it("in tests and development, data that does not match outputSchema fails the call", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const { client } = await served([
      board({ run: async () => ({ summary: "Wrong.", data: { rows: [{ id: 1 }] } }) }),
    ]);
    const res = await client.callTool({ name: "acme_issue_board", arguments: { project_id: "p" } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toMatch(/outputSchema/);
  });

  it("in production it logs the mismatch and answers with the summary alone, so the model keeps it", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { client } = await served([
      board({ run: async () => ({ summary: "Wrong.", data: { rows: [{ id: 1 }] } }) }),
    ]);
    const res = await client.callTool({ name: "acme_issue_board", arguments: { project_id: "p" } });
    // The SDK's own Client rejects structuredContent that does not match the
    // listed outputSchema, so the data cannot ride along; the text does.
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toBeUndefined();
    expect((res.content as Array<{ text: string }>)[0]?.text).toMatch(/^Wrong\./);
    expect(res._meta?.dataInvalid).toBe(true);
    expect(stderr.mock.calls.map((c) => String(c[0])).join("")).toMatch(/outputSchema/);
  });
});

describe("registerViews: app tools", () => {
  it("registers app tools visible to the app only, hidden from the model", async () => {
    const { byName } = await served([board()]);
    expect(byName.get("acme_issue_board_page")?._meta?.ui).toEqual({ visibility: ["app"] });
    expect(byName.get("acme_issue_board_page")?.annotations?.readOnlyHint).toBe(true);
  });

  it("leaves write app tools out entirely while writes are off", async () => {
    const { byName, client } = await served([board()], { writesEnabled: false });
    expect(byName.has("acme_issue_close")).toBe(false);
    const res = await client.callTool({ name: "acme_issue_close", arguments: { id: "1" } });
    expect(res.isError).toBe(true);
  });

  it("registers write app tools when writes are on: [WRITE], not read-only, app listed explicitly", async () => {
    const { byName, client, ctx } = await served([board()], { writesEnabled: true });
    const tool = byName.get("acme_issue_close");
    expect(tool?.description?.startsWith("[WRITE]")).toBe(true);
    expect(tool?.annotations?.readOnlyHint).toBe(false);
    expect(tool?._meta?.ui).toEqual({ visibility: ["app"] });
    await client.callTool({ name: "acme_issue_close", arguments: { id: "9" } });
    expect(ctx.calls).toEqual(["close:9"]);
  });

  it("accepts extra app tools not owned by a view (the second escape hatch)", async () => {
    const server = new McpServer({ name: "acme", version: "1.0.0" });
    registerViews(server, [board()], {
      prefix: "acme",
      writesEnabled: false,
      context: { calls: [] },
      appTools: [
        {
          name: "acme_lookup",
          description: "Look one thing up for a view.",
          run: async () => ({ summary: "Found.", data: { ok: true } }),
        },
      ],
    });
    const client = await connect(server);
    const tools = (await client.listTools()).tools;
    expect(tools.find((t) => t.name === "acme_lookup")?._meta?.ui).toEqual({
      visibility: ["app"],
    });
  });
});

describe("registerViews: the ui:// resource", () => {
  it("serves the HTML with the MCP App MIME type, CSP, permissions and border on the contents item", async () => {
    const { client } = await served([
      board({
        csp: { connectDomains: ["https://api.acme.example"] },
        permissions: { clipboardWrite: {} },
        prefersBorder: false,
      }),
    ]);
    const read = await client.readResource({ uri: "ui://acme/issue_board/v1" });
    const item = read.contents[0] as {
      mimeType: string;
      text: string;
      _meta: Record<string, unknown>;
    };
    expect(item.mimeType).toBe(MCP_APP_MIME_TYPE);
    expect(item.text).toBe(HTML);
    expect(item._meta.ui).toEqual({
      csp: {
        connectDomains: ["https://api.acme.example"],
        resourceDomains: [],
        frameDomains: [],
        baseUriDomains: [],
      },
      permissions: { clipboardWrite: {} },
      prefersBorder: false,
    });
  });

  it("defaults to an empty CSP and a border, and names the view's hash for caching", async () => {
    const { client } = await served([board()]);
    const read = await client.readResource({ uri: "ui://acme/issue_board/v1" });
    const item = read.contents[0] as { _meta: Record<string, Record<string, unknown>> };
    expect(item._meta.ui?.prefersBorder).toBe(true);
    expect(item._meta.ui?.csp).toEqual({
      connectDomains: [],
      resourceDomains: [],
      frameDomains: [],
      baseUriDomains: [],
    });
    const view = item._meta[VIEW_META_KEY] as { hash: string; etag: string; major: number };
    expect(view.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(view.etag).toBe(`"sha256-${view.hash}"`);
    expect(view.major).toBe(1);
  });

  it("reads the HTML file once, when the views are prepared, not on each request", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kit-view-"));
    dirs.push(dir);
    const file = join(dir, "board.html");
    writeFileSync(file, HTML);
    const set = prepareViews([board({ html: file })], { prefix: "acme" });
    writeFileSync(file, "<!doctype html><p>changed on disk</p>");
    for (let i = 0; i < 3; i++) {
      const server = new McpServer({ name: "acme", version: "1.0.0" });
      set.register(server, { writesEnabled: false, context: { calls: [] } });
      const client = await connect(server);
      const read = await client.readResource({ uri: "ui://acme/issue_board/v1" });
      expect((read.contents[0] as { text: string }).text).toBe(HTML);
    }
    expect(set.stats()).toEqual({ servers: 3, htmlReads: 1 });
  });

  it("puts the major version in the URI", async () => {
    const { byName } = await served([board({ major: 2 })]);
    expect((byName.get("acme_issue_board")?._meta?.ui as { resourceUri: string }).resourceUri).toBe(
      "ui://acme/issue_board/v2",
    );
  });
});

describe("prepareViews: invariants at startup", () => {
  it("throws on a violation, naming every one, before anything registers", () => {
    expect(() =>
      prepareViews([board({ name: "other_board", csp: { connectDomains: ["*"] } })], {
        prefix: "acme",
      }),
    ).toThrow(/prefix[\s\S]*csp-explicit-host/);
  });
});
