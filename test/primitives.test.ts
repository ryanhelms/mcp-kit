import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  buildCatalogIndex,
  cursorPagingParams,
  op,
  type ExecuteHooks,
} from "../src/catalog/index.js";
import type { LearningConfig } from "../src/learning/store.js";
import {
  bindTemplate,
  createPrimitives,
  defineTool,
  registerAll,
} from "../src/primitives/index.js";
import type { KitToolContext, VendorProfile } from "../src/primitives/types.js";
import type { AuditEntry } from "../src/util/audit.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function learningConfig(enabled: boolean): LearningConfig {
  const d = mkdtempSync(join(tmpdir(), "kit-prim-"));
  dirs.push(d);
  return {
    prefix: "acme",
    compiledDir: join(d, "compiled"),
    intentLogPath: join(d, "intents.jsonl"),
    compiledCap: 5,
    promoteAfter: 2,
    enabled,
  };
}

const INDEX = buildCatalogIndex([
  op({
    id: "issues.list",
    group: "issues",
    title: "List issues",
    method: "GET",
    path: "projects/{project_id}/issues",
    extraQuery: ["filter[status]"],
  }),
  op({
    id: "issues.create",
    group: "issues",
    title: "Create issue",
    method: "POST",
    path: "projects/{project_id}/issues",
  }),
  op({
    id: "issues.delete",
    group: "issues",
    title: "Delete issue",
    method: "DELETE",
    path: "projects/{project_id}/issues/{id}",
  }),
  // A read with a JSON body (Notion's POST /v1/search shape).
  op({
    id: "issues.search",
    group: "issues",
    title: "Search issues",
    method: "POST",
    path: "projects/{project_id}/issues/search",
    writes: false,
    extraParams: [
      { name: "query", in: "body", required: false, type: "string", describe: "Search text." },
    ],
  }),
  // A POST read that pages in its body (Notion's query shape).
  op({
    id: "issues.query",
    group: "issues",
    title: "Query issues",
    method: "POST",
    path: "projects/{project_id}/issues/query",
    writes: false,
    extraParams: cursorPagingParams({ in: "body", max: 100 }),
  }),
]);

interface TestCtx extends KitToolContext {
  requests: Array<{ url: string; method: string; body?: unknown }>;
}

function makeProfile(payload?: unknown): VendorProfile<TestCtx> {
  return {
    prefix: "acme",
    vendorLabel: "Acme",
    index: INDEX,
    contextSchema: {
      project_id: z.string().optional().describe("Project id."),
      region: z.enum(["US", "EMEA"]).optional().describe("Region."),
    },
    contextKeys: ["project_id", "region"],
    inferDeny: ["region"],
    executeHooks: (ctx): ExecuteHooks => ({
      request: async (url, opts) => {
        ctx.requests.push({ url, method: opts.method, body: opts.body });
        if (payload !== undefined) return payload;
        return {
          results: [{ id: 1, status: "open" }],
          pagination: { limit: 25, offset: 0, totalResults: 1 },
        };
      },
      naming: { prefix: "acme" },
      scopeKeys: new Set(["project_id"]),
      reservedKeys: new Set(["region"]),
    }),
    rateLimitOf: () => ({ remaining: 41 }),
    extraTools: [
      defineTool<TestCtx, z.ZodRawShape>({
        name: "acme_whoami",
        title: "Who am I",
        description: "Vendor-supplied identity probe.",
        inputSchema: {},
        handler: async () => ({ data: { userId: "u1" }, truncated: false }),
      }),
    ],
  };
}

async function connected(
  opts: {
    writes?: boolean;
    learningEnabled?: boolean;
    sample?: TestCtx["sample"];
    payload?: unknown;
  } = {},
) {
  const profile = makeProfile(opts.payload);
  const audits: AuditEntry[] = [];
  const ctx: TestCtx = {
    config: {
      writesEnabled: opts.writes ?? false,
      samplingEnabled: opts.sample !== undefined,
      learning: learningConfig(opts.learningEnabled ?? true),
      writesEnvVar: "ACME_MCP_ENABLE_WRITES",
    },
    auth: {
      getAccessToken: async () => "t",
      describe: () => ({ expiresAt: null, scope: null, origin: "request" }),
    },
    audit: (entry) => audits.push(entry),
    fetchImpl: fetch,
    sample: opts.sample,
    requests: [],
  };
  const tools = createPrimitives(profile, { auditActor: async () => "tester@example.com" });
  const server = new McpServer({ name: "acme-test", version: "0.0.0" });
  registerAll(server, ctx, { tools, profile, auditActor: async () => "tester@example.com" });
  const client = new Client({ name: "t", version: "0.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { client, ctx, audits };
}

function text(res: unknown): string {
  return ((res as { content?: Array<{ text: string }> }).content ?? [])[0]?.text ?? "";
}

describe("createPrimitives + registerAll", () => {
  it("registers the six generated tools plus vendor extras, writes filtered off by default", async () => {
    const { client } = await connected();
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "acme_call",
      "acme_describe_endpoint",
      "acme_list_endpoints",
      "acme_promote",
      "acme_solve",
      "acme_whoami",
    ]);
  });

  it("registers call_write only when writes are enabled", async () => {
    const { client } = await connected({ writes: true });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("acme_call_write");
  });

  it("list_endpoints sketches groups, rejects unknown groups, searches", async () => {
    const { client } = await connected();
    const sketch = JSON.parse(
      text(await client.callTool({ name: "acme_list_endpoints", arguments: {} })),
    );
    expect(sketch.data[0].group).toBe("issues");
    const bad = await client.callTool({
      name: "acme_list_endpoints",
      arguments: { group: "nope" },
    });
    expect(bad.isError).toBe(true);
    const found = JSON.parse(
      text(
        await client.callTool({ name: "acme_list_endpoints", arguments: { query: "issues list" } }),
      ),
    );
    expect(found.data[0].endpoint_id).toBe("issues.list");
  });

  it("call executes a read via the vendor hooks and carries _meta.rateLimit", async () => {
    const { client, ctx } = await connected();
    const res = await client.callTool({
      name: "acme_call",
      arguments: {
        endpoint_id: "issues.list",
        project_id: "p1",
        args: { "filter[status]": "open" },
      },
    });
    expect(res.isError).toBeFalsy();
    expect((res as { _meta?: { rateLimit?: { remaining: number } } })._meta?.rateLimit).toEqual({
      remaining: 41,
    });
    expect(ctx.requests[0]).toMatchObject({ url: "projects/p1/issues", method: "GET" });
    const body = JSON.parse(text(res));
    expect(body.total).toBe(1);
  });

  it("call refuses write endpoints; with writes off it names no write tool", async () => {
    const { client } = await connected();
    const res = await client.callTool({
      name: "acme_call",
      arguments: { endpoint_id: "issues.create", project_id: "p1" },
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("Writes are not available through this server.");
    expect(text(res)).not.toContain("call_write");
  });

  it("call refuses write endpoints with writes on, naming call_write and the env var", async () => {
    const { client } = await connected({ writes: true });
    const res = await client.callTool({
      name: "acme_call",
      arguments: { endpoint_id: "issues.create", project_id: "p1" },
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("acme_call_write (requires ACME_MCP_ENABLE_WRITES=true)");
  });

  it("call_write audits before executing, with the actor and path args", async () => {
    const { client, audits, ctx } = await connected({ writes: true });
    const res = await client.callTool({
      name: "acme_call_write",
      arguments: { endpoint_id: "issues.create", project_id: "p1", body: { title: "x" } },
    });
    expect(res.isError).toBeFalsy();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      tool: "acme_call_write",
      actor: "tester@example.com",
      projectId: "p1",
    });
    expect(ctx.requests[0]).toMatchObject({ method: "POST", body: { title: "x" } });
  });

  it("call_write DELETE demands confirm=true", async () => {
    const { client } = await connected({ writes: true });
    const res = await client.callTool({
      name: "acme_call_write",
      arguments: { endpoint_id: "issues.delete", project_id: "p1", args: { id: "9" } },
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("confirm=true");
  });

  it("solve with no endpoint returns the sketch, never executing", async () => {
    const { client, ctx } = await connected();
    const res = JSON.parse(
      text(await client.callTool({ name: "acme_solve", arguments: { goal: "whatever" } })),
    );
    expect(res.hint).toContain("acme_solve");
    expect(ctx.requests).toHaveLength(0);
  });

  it("solve with an inferred endpoint executes and records toward a promote_hint", async () => {
    const { client } = await connected();
    const call = () =>
      client.callTool({
        name: "acme_solve",
        arguments: {
          goal: "list open issues",
          endpoint_id: "issues.list",
          cluster_id: "list_open_issues",
          project_id: "p1",
        },
      });
    await call();
    const second = JSON.parse(text(await call()));
    expect(second.resolved.endpoint_id).toBe("issues.list");
    expect(second.promote_hint.skeleton.name).toBe("acme_list_open_issues");
    for (const t of second.promote_hint.traces) expect(t.goal).toBe("");
  });

  it("sampling: caller scope is authoritative and deny-listed keys are stripped from inferred args", async () => {
    const sample = vi.fn(async () => ({
      endpoint_id: "issues.list",
      cluster_id: "list_open_issues",
      confidence: "high" as const,
      args: { project_id: "EVIL", region: "EMEA", "filter[status]": "open" },
      why: "",
    }));
    const { client, ctx } = await connected({ sample });
    const res = await client.callTool({
      name: "acme_solve",
      arguments: { goal: "list open issues", project_id: "p1" },
    });
    expect(res.isError).toBeFalsy();
    expect(sample).toHaveBeenCalledOnce();
    expect(ctx.requests[0]?.url).toBe("projects/p1/issues"); // not EVIL
  });

  it("promote registers a live tool which then answers via the compiled path", async () => {
    const { client, ctx } = await connected();
    const promoted = await client.callTool({
      name: "acme_promote",
      arguments: {
        name: "acme_list_open_issues",
        description: "Compiled shortcut for open issues.",
        endpoint_id: "issues.list",
        cluster_id: "list_open_issues",
        params: [{ name: "project_id", type: "string", required: true, describe: "Project id." }],
        arg_template: { project_id: "$project_id", "filter[status]": "open" },
      },
    });
    expect(promoted.isError).toBeFalsy();
    const res = await client.callTool({
      name: "acme_list_open_issues",
      arguments: { project_id: "p1" },
    });
    expect(res.isError).toBeFalsy();
    expect(ctx.requests.at(-1)).toMatchObject({ url: "projects/p1/issues" });
    // And solve now routes the same cluster through the compiled tool.
    const solved = JSON.parse(
      text(
        await client.callTool({
          name: "acme_solve",
          arguments: { goal: "again", cluster_id: "list_open_issues", project_id: "p1" },
        }),
      ),
    );
    expect(solved.used_tool).toBe("acme_list_open_issues");
  });

  it("with learning disabled: no promote, no recording, no compiled registration", async () => {
    const { client, ctx } = await connected({ learningEnabled: false });
    // Promote is not even listed — offering a tool that can only
    // refuse would still put a dead tool in front of every caller's model.
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).not.toContain("acme_promote");
    const promoted = await client.callTool({
      name: "acme_promote",
      arguments: {
        name: "acme_x",
        description: "d",
        endpoint_id: "issues.list",
        cluster_id: "x",
        params: [],
        arg_template: {},
      },
    });
    expect(promoted.isError).toBe(true); // unregistered tool
    const solved = JSON.parse(
      text(
        await client.callTool({
          name: "acme_solve",
          arguments: { goal: "g", endpoint_id: "issues.list", cluster_id: "c", project_id: "p1" },
        }),
      ),
    );
    expect(solved.promote_hint).toBeUndefined();
    expect(ctx.requests).toHaveLength(1); // the read itself still ran
  });

  it("bindTemplate drops unbound optional keys but keeps literals", () => {
    expect(bindTemplate({ a: "$x", lit: "fixed" }, {})).toEqual({ lit: "fixed" });
    // Caller-supplied extras pass through when not templated (forma behavior).
    expect(bindTemplate({ a: "$x" }, { x: "1" })).toEqual({ a: "1", x: "1" });
  });

  it("tool invariants: a vendor extra without the prefix is refused at registration", async () => {
    const profile = makeProfile();
    profile.extraTools.push(
      defineTool<TestCtx, z.ZodRawShape>({
        name: "rogue_tool",
        title: "r",
        description: "r",
        inputSchema: {},
        handler: async () => ({}),
      }),
    );
    const tools = createPrimitives(profile, { auditActor: async () => "a" });
    const server = new McpServer({ name: "x", version: "0.0.0" });
    const ctx: TestCtx = {
      config: {
        writesEnabled: false,
        samplingEnabled: false,
        learning: learningConfig(true),
        writesEnvVar: "X",
      },
      auth: {
        getAccessToken: async () => "t",
        describe: () => ({ expiresAt: null, scope: null, origin: "request" }),
      },
      audit: () => {},
      fetchImpl: fetch,
      requests: [],
    };
    expect(() => registerAll(server, ctx, { tools, profile, auditActor: async () => "a" })).toThrow(
      /missing acme_ prefix/,
    );
  });
});

/** An RFI-shaped page: six fields a typed caller keeps, plus the bulk it does not. */
function rfiPage(n: number) {
  return {
    results: Array.from({ length: n }, (_, i) => ({
      id: 1000 + i,
      number: `RFI-${i}`,
      subject: `Clarify detail ${i} on sheet A-${i}`,
      status: i % 3 === 0 ? "closed" : "open",
      due_date: "2026-10-31",
      assignee: { id: 7, name: "Pat Lee", email: "pat@example.com", company: "Acme" },
      question: "q".repeat(400),
      location: { id: 3, name: "Level 2", path: "Building A > Level 2" },
      cost_impact: { status: "tbd", value: null },
      reference: "r".repeat(120),
    })),
    pagination: { limit: n, offset: 0, totalResults: n },
  };
}

const RFI_FIELDS = ["id", "number", "subject", "status", "due_date", "assignee.name"];

describe("typed-caller fields and budget_bytes", () => {
  it("100 rows of 6 fields come back in one answer", async () => {
    const { client, ctx } = await connected({ payload: rfiPage(100) });
    const res = await client.callTool({
      name: "acme_call",
      arguments: {
        endpoint_id: "issues.list",
        project_id: "p1",
        fields: RFI_FIELDS,
        budget_bytes: 65536,
      },
    });
    expect(res.isError).toBeFalsy();
    const out = JSON.parse(text(res));
    expect(ctx.requests).toHaveLength(1);
    expect(out.truncated).toBe(false);
    expect(out.count).toBe(100);
    expect(out.data).toHaveLength(100);
    expect(out.data[5]).toEqual({
      id: 1005,
      number: "RFI-5",
      subject: "Clarify detail 5 on sheet A-5",
      status: "open",
      due_date: "2026-10-31",
      assignee: { name: "Pat Lee" },
    });
    // The projection alone is over the model budget, so both halves are needed.
    expect(Buffer.byteLength(text(res))).toBeGreaterThan(8 * 1024);
    expect((res as { _meta?: { truncated?: boolean } })._meta?.truncated).toBeUndefined();
  });

  it("the model path is unchanged: no arguments, 8 KB, tail-dropped and marked", async () => {
    const { client } = await connected({ payload: rfiPage(100) });
    const res = await client.callTool({
      name: "acme_call",
      arguments: { endpoint_id: "issues.list", project_id: "p1" },
    });
    const out = JSON.parse(text(res));
    expect(out.truncated).toBe(true);
    expect(out.count).toBeLessThan(100);
    expect(Buffer.byteLength(text(res))).toBeLessThanOrEqual(8 * 1024);
    expect((res as { _meta?: { truncated?: boolean } })._meta?.truncated).toBe(true);
  });

  it("fields without budget_bytes still get the 8 KB budget", async () => {
    const { client } = await connected({ payload: rfiPage(100) });
    const out = JSON.parse(
      text(
        await client.callTool({
          name: "acme_call",
          arguments: { endpoint_id: "issues.list", project_id: "p1", fields: RFI_FIELDS },
        }),
      ),
    );
    expect(out.truncated).toBe(true);
    expect(out.count).toBeLessThan(100);
    expect(Object.keys(out.data[0]).sort()).toEqual(
      ["assignee", "due_date", "id", "number", "status", "subject"].sort(),
    );
  });

  it("budget_bytes is capped at 64 KB by the schema", async () => {
    const { client, ctx } = await connected({ payload: rfiPage(100) });
    const res = await client.callTool({
      name: "acme_call",
      arguments: { endpoint_id: "issues.list", project_id: "p1", budget_bytes: 65537 },
    });
    expect(res.isError).toBe(true);
    expect(ctx.requests).toHaveLength(0);
  });

  it("fields and budget_bytes never reach the vendor query", async () => {
    const seen: Array<Record<string, string | undefined>> = [];
    const profile = makeProfile(rfiPage(1));
    const hooks = profile.executeHooks;
    profile.executeHooks = (ctx) => {
      const h = hooks(ctx);
      return {
        ...h,
        request: async (url, opts) => {
          seen.push(opts.query);
          return h.request(url, opts);
        },
      };
    };
    const ctx = {
      config: {
        writesEnabled: false,
        samplingEnabled: false,
        learning: learningConfig(false),
        writesEnvVar: "ACME_MCP_ENABLE_WRITES",
      },
      auth: {
        getAccessToken: async () => "t",
        describe: () => ({ expiresAt: null, scope: null, origin: "request" as const }),
      },
      audit: () => undefined,
      fetchImpl: fetch,
      requests: [],
    } as TestCtx;
    const tools = createPrimitives(profile, { auditActor: async () => "x" });
    const server = new McpServer({ name: "acme-test", version: "0.0.0" });
    registerAll(server, ctx, { tools, profile, auditActor: async () => "x" });
    const client = new Client({ name: "t", version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    await client.callTool({
      name: "acme_call",
      arguments: {
        endpoint_id: "issues.list",
        project_id: "p1",
        fields: ["id"],
        budget_bytes: 16384,
      },
    });
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0] ?? {})).not.toContain("fields");
    expect(Object.keys(seen[0] ?? {})).not.toContain("budget_bytes");
  });
});

describe("reads with a body", () => {
  it("describe_endpoint routes a writes:false POST to call and lists its body param", async () => {
    const { client } = await connected();
    const res = JSON.parse(
      text(
        await client.callTool({
          name: "acme_describe_endpoint",
          arguments: { endpoint_id: "issues.search" },
        }),
      ),
    );
    expect(res.data.call).toBe("acme_call");
    expect(res.data.params).toContainEqual(expect.objectContaining({ name: "query", in: "body" }));
  });

  it("call runs a writes:false POST and sends its body, with writes off and no audit", async () => {
    const { client, ctx, audits } = await connected();
    const res = await client.callTool({
      name: "acme_call",
      arguments: { endpoint_id: "issues.search", project_id: "p1", body: { query: "leak" } },
    });
    expect(res.isError, text(res)).toBeFalsy();
    expect(ctx.requests).toEqual([
      { url: "projects/p1/issues/search", method: "POST", body: { query: "leak" } },
    ]);
    expect(JSON.parse(text(res)).total).toBe(1);
    expect(audits).toEqual([]);
  });

  it("call runs a writes:false POST with no body", async () => {
    const { client, ctx } = await connected();
    const res = await client.callTool({
      name: "acme_call",
      arguments: { endpoint_id: "issues.search", project_id: "p1" },
    });
    expect(res.isError, text(res)).toBeFalsy();
    expect(ctx.requests).toEqual([
      { url: "projects/p1/issues/search", method: "POST", body: undefined },
    ]);
  });

  it("call refuses a body on a GET, before any request", async () => {
    const { client, ctx } = await connected();
    const res = await client.callTool({
      name: "acme_call",
      arguments: { endpoint_id: "issues.list", project_id: "p1", body: { query: "x" } },
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/body/);
    expect(ctx.requests).toEqual([]);
  });

  it("call refuses a declared body field passed in args, so it never leaks into the query", async () => {
    const { client, ctx } = await connected();
    const res = await client.callTool({
      name: "acme_call",
      arguments: { endpoint_id: "issues.search", project_id: "p1", args: { query: "leak" } },
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/body/);
    expect(ctx.requests).toEqual([]);
  });

  it("call still refuses a writes:true POST, even with a body and writes on", async () => {
    const { client, ctx, audits } = await connected({ writes: true });
    const res = await client.callTool({
      name: "acme_call",
      arguments: { endpoint_id: "issues.create", project_id: "p1", body: { title: "x" } },
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("acme_call_write");
    expect(ctx.requests).toEqual([]);
    expect(audits).toEqual([]);
  });

  it("call_write still refuses a writes:false POST", async () => {
    const { client, ctx } = await connected({ writes: true });
    const res = await client.callTool({
      name: "acme_call_write",
      arguments: { endpoint_id: "issues.search", project_id: "p1", body: { query: "x" } },
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("acme_call");
    expect(ctx.requests).toEqual([]);
  });

  it("solve runs an inferred writes:false POST with its body", async () => {
    const { client, ctx } = await connected();
    const res = await client.callTool({
      name: "acme_solve",
      arguments: {
        goal: "find leaks",
        endpoint_id: "issues.search",
        cluster_id: "search_issues",
        project_id: "p1",
        body: { query: "leak" },
      },
    });
    expect(res.isError, text(res)).toBeFalsy();
    expect(ctx.requests).toEqual([
      { url: "projects/p1/issues/search", method: "POST", body: { query: "leak" } },
    ]);
    expect(JSON.parse(text(res)).resolved.endpoint_id).toBe("issues.search");
  });

  it("solve still refuses a writes:true POST", async () => {
    const { client, ctx } = await connected({ writes: true });
    const res = await client.callTool({
      name: "acme_solve",
      arguments: {
        goal: "make one",
        endpoint_id: "issues.create",
        project_id: "p1",
        body: { title: "x" },
      },
    });
    expect(res.isError).toBe(true);
    expect(ctx.requests).toEqual([]);
  });

  it("cursorPagingParams({ in: 'body' }) pages in the body: listed as body, sent in body, refused in args", async () => {
    const { client, ctx } = await connected();
    const described = JSON.parse(
      text(
        await client.callTool({
          name: "acme_describe_endpoint",
          arguments: { endpoint_id: "issues.query" },
        }),
      ),
    );
    expect(described.data.params).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "start_cursor", in: "body" }),
        expect.objectContaining({ name: "page_size", in: "body" }),
      ]),
    );
    const res = await client.callTool({
      name: "acme_call",
      arguments: {
        endpoint_id: "issues.query",
        project_id: "p1",
        body: { start_cursor: "c2", page_size: 10 },
      },
    });
    expect(res.isError, text(res)).toBeFalsy();
    expect(ctx.requests).toEqual([
      {
        url: "projects/p1/issues/query",
        method: "POST",
        body: { start_cursor: "c2", page_size: 10 },
      },
    ]);
    const wrong = await client.callTool({
      name: "acme_call",
      arguments: { endpoint_id: "issues.query", project_id: "p1", args: { start_cursor: "c2" } },
    });
    expect(wrong.isError).toBe(true);
    expect(text(wrong)).toMatch(/start_cursor belongs in body/);
    expect(ctx.requests).toHaveLength(1);
  });
});
