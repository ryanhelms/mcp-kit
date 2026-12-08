import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { RequestTokenSource } from "../src/auth/tokenSource.js";
import { saveCompiled } from "../src/learning/store.js";
import type { CompiledPlan } from "../src/learning/types.js";
import { createPrimitives, createToolTable, defineTool } from "../src/primitives/index.js";
import type { LearningConfig } from "../src/learning/store.js";
import {
  acmeCtx,
  acmeProfile,
  bareServer,
  cleanupDirs,
  learningConfig,
  type Upstream,
} from "./helpers.js";

/*
 * The stateless transport builds a server per
 * POST, and every build re-validated the tool list and re-read the
 * compiled-plan directory from disk. A ToolTable is built once per process:
 * invariants are checked once, compiled plans are read once and re-read only
 * when the directory changes or a plan is promoted or evicted in-process.
 * Registering onto each per-request McpServer is all that is left per POST.
 */

afterEach(() => {
  vi.restoreAllMocks();
  cleanupDirs();
});

const profile = acmeProfile();
const auditActor = async () => "tester";

function plan(name: string): CompiledPlan {
  return {
    name,
    title: name,
    description: `Compiled ${name}.`,
    write: false,
    endpointId: "issues.list",
    params: [{ name: "project_id", type: "string", required: true, describe: "Project id." }],
    argTemplate: { project_id: "$project_id" },
    cluster: name.replace(/^acme_/, ""),
    hits: 0,
    createdAt: "2026-10-17T00:00:00.000Z",
    lastUsedAt: "2026-10-17T00:00:00.000Z",
  };
}

async function listed(
  table: ReturnType<typeof createToolTable>,
  learning: LearningConfig,
  writes = false,
) {
  const upstream: Upstream[] = [];
  const server = bareServer();
  table.register(server, acmeCtx(new RequestTokenSource("t"), upstream, { learning, writes }));
  const client = new Client({ name: "t", version: "0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { client, names: (await client.listTools()).tools.map((t) => t.name).sort() };
}

describe("createToolTable", () => {
  it("checks the tool invariants once, at construction", () => {
    const bad = defineTool({
      name: "other_tool",
      title: "x",
      description: "x",
      inputSchema: {},
      handler: async () => ({}),
    });
    expect(() =>
      createToolTable({
        tools: [...createPrimitives(profile, { auditActor }), bad],
        profile,
        auditActor,
      }),
    ).toThrow(/missing acme_ prefix/);
  });

  it("reads the compiled-plan directory once across 100 per-request servers", async () => {
    const learning = learningConfig(true);
    saveCompiled(learning, plan("acme_open_issues"));
    const table = createToolTable({
      tools: createPrimitives(profile, { auditActor }),
      profile,
      auditActor,
    });
    for (let i = 0; i < 100; i++) {
      const server = bareServer();
      table.register(server, acmeCtx(new RequestTokenSource(`t${i}`), [], { learning }));
    }
    expect(table.stats()).toEqual({ servers: 100, planLoads: 1 });
    // And the plan really is on every server, not just counted.
    expect((await listed(table, learning)).names).toContain("acme_open_issues");
  });

  it("re-reads when a plan file appears on disk, and only then", async () => {
    const learning = learningConfig(true);
    const table = createToolTable({
      tools: createPrimitives(profile, { auditActor }),
      profile,
      auditActor,
    });
    expect((await listed(table, learning)).names).not.toContain("acme_later");
    await listed(table, learning);
    expect(table.stats().planLoads).toBe(1);
    saveCompiled(learning, plan("acme_later"));
    expect((await listed(table, learning)).names).toContain("acme_later");
    await listed(table, learning);
    expect(table.stats().planLoads).toBe(2);
  });

  it("a plan promoted on one request's server is on the next request's", async () => {
    const learning = learningConfig(true);
    const table = createToolTable({
      tools: createPrimitives(profile, { auditActor }),
      profile,
      auditActor,
    });
    const first = await listed(table, learning);
    const promoted = await first.client.callTool({
      name: "acme_promote",
      arguments: {
        name: "acme_list_open_issues",
        description: "Compiled shortcut for open issues.",
        endpoint_id: "issues.list",
        cluster_id: "list_open_issues",
        params: [{ name: "project_id", type: "string", required: true, describe: "Project id." }],
        arg_template: { project_id: "$project_id" },
      },
    });
    expect(promoted.isError).toBeFalsy();
    expect((await listed(table, learning)).names).toContain("acme_list_open_issues");
  });

  it("never touches the disk when learning is off (bearer mode)", async () => {
    const table = createToolTable({
      tools: createPrimitives(profile, { auditActor }),
      profile,
      auditActor,
    });
    const off = learningConfig(false);
    for (let i = 0; i < 5; i++) await listed(table, off);
    expect(table.stats()).toEqual({ servers: 5, planLoads: 0 });
  });

  it("still filters per request: one table serves a read-only and a writes-enabled context", async () => {
    const learning = learningConfig(false);
    const table = createToolTable({
      tools: createPrimitives(profile, { auditActor }),
      profile,
      auditActor,
    });
    expect((await listed(table, learning, false)).names).not.toContain("acme_call_write");
    expect((await listed(table, learning, true)).names).toContain("acme_call_write");
  });

  it("each server gets its own host: a promote on one is not double-registered on another", async () => {
    const learning = learningConfig(true);
    const table = createToolTable({
      tools: createPrimitives(profile, { auditActor }),
      profile,
      auditActor,
    });
    const a = await listed(table, learning);
    const b = await listed(table, learning);
    await a.client.callTool({
      name: "acme_promote",
      arguments: {
        name: "acme_only_a",
        description: "Compiled.",
        endpoint_id: "issues.list",
        cluster_id: "only_a",
        params: [],
        arg_template: {},
      },
    });
    expect((await a.client.listTools()).tools.map((t) => t.name)).toContain("acme_only_a");
    // b was built before the promote; its tool list is its own.
    expect((await b.client.listTools()).tools.map((t) => t.name)).not.toContain("acme_only_a");
  });
});
