import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildCatalogIndex, op } from "../src/catalog/index.js";
import { CLUSTER_ID, slugCluster } from "../src/learning/intent.js";
import {
  appendIntent,
  clusterHits,
  maybePromoteHint,
  paramNameFor,
  readIntents,
} from "../src/learning/log.js";
import {
  evictLru,
  isValidPlan,
  loadCompiled,
  planFileName,
  saveCompiled,
  type LearningConfig,
} from "../src/learning/store.js";
import type { IntentRecord } from "../src/learning/types.js";
import { validatePromote } from "../src/learning/validate.js";
import { fenceGoal, parseSampleJson, samplingSystem } from "../src/learning/sample.js";
import { McpKitError } from "../src/util/errors.js";

const dirs: string[] = [];
function learning(enabled = true, overrides: Partial<LearningConfig> = {}): LearningConfig {
  const d = mkdtempSync(join(tmpdir(), "kit-learning-"));
  dirs.push(d);
  return {
    prefix: "acme",
    compiledDir: join(d, "compiled"),
    intentLogPath: join(d, "intents.jsonl"),
    compiledCap: 3,
    promoteAfter: 3,
    enabled,
    ...overrides,
  };
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function record(partial: Partial<IntentRecord> = {}): IntentRecord {
  return {
    ts: new Date().toISOString(),
    goal: "list the open issues",
    cluster_id: "list_open_issues",
    endpointId: "issues.list",
    argKeys: ["project_id"],
    writes: false,
    ...partial,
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
]);

describe("promote hints", () => {
  it("hints after the threshold, with goal text STRIPPED from traces", () => {
    const l = learning();
    const records = [record(), record(), record()];
    for (const r of records) appendIntent(l.intentLogPath, r);
    const hint = maybePromoteHint(records, record(), 3, { prefix: l.prefix });
    expect(hint).toBeDefined();
    expect(hint!.skeleton.name).toBe("acme_list_open_issues");
    expect(hint!.hint).toContain("acme_promote");
    for (const t of hint!.traces) expect(t.goal).toBe("");
  });

  it("never hints for writes and never matches across endpoints", () => {
    expect(
      maybePromoteHint([record()], record({ writes: true }), 1, { prefix: "acme" }),
    ).toBeUndefined();
    const other = record({ endpointId: "other.list" });
    expect(clusterHits([record()], other)).toHaveLength(0);
  });

  it("paramNameFor snake_cases camelCase and bracketed keys", () => {
    expect(paramNameFor("sortBy")).toBe("sort_by");
    expect(paramNameFor("filter[status]")).toBe("filter_status");
  });

  it("readIntents skips corrupt lines", () => {
    const l = learning();
    mkdirSync(join(l.intentLogPath, ".."), { recursive: true });
    writeFileSync(l.intentLogPath, JSON.stringify(record()) + "\nnot json\n");
    expect(readIntents(l.intentLogPath)).toHaveLength(1);
  });
});

describe("compiled store", () => {
  function plan(name = "acme_list_open_issues") {
    return {
      name,
      title: "t",
      description: "d",
      write: false,
      endpointId: "issues.list",
      params: [],
      argTemplate: {},
      cluster: "list_open_issues",
      hits: 0,
      createdAt: "2026-01-01",
      lastUsedAt: "2026-01-01",
    };
  }

  it("round-trips plans, skipping malformed and duplicate files", () => {
    const l = learning();
    saveCompiled(l, plan());
    mkdirSync(l.compiledDir, { recursive: true });
    writeFileSync(join(l.compiledDir, "junk.json"), "{broken");
    writeFileSync(join(l.compiledDir, "bad-name.json"), JSON.stringify(plan("not_prefixed")));
    expect(loadCompiled(l).map((p) => p.name)).toEqual(["acme_list_open_issues"]);
  });

  it("returns NOTHING when learning is disabled (bearer mode)", () => {
    const l = learning(false);
    // Write a valid plan with a briefly-enabled config, then read disabled.
    saveCompiled({ ...l, enabled: true }, plan());
    expect(loadCompiled(l)).toEqual([]);
  });

  it("refuses traversal-shaped plan file names", () => {
    const l = learning();
    for (const name of ["../escape", "acme_ok/../bad", "acme_\0bad"]) {
      expect(() => planFileName(name, l)).toThrow(McpKitError);
    }
  });

  it("evicts the least-recently-used plan at the cap", () => {
    const l = learning();
    const plans = [
      { ...plan("acme_a"), lastUsedAt: "2026-01-03" },
      { ...plan("acme_b"), lastUsedAt: "2026-01-01" },
      { ...plan("acme_c"), lastUsedAt: "2026-01-02" },
    ];
    for (const p of plans) saveCompiled(l, p);
    const evicted = evictLru(l, plans);
    expect(evicted?.name).toBe("acme_b");
    expect(
      loadCompiled(l)
        .map((p) => p.name)
        .sort(),
    ).toEqual(["acme_a", "acme_c"]);
  });

  it("isValidPlan enforces the prefix shape", () => {
    const l = learning();
    expect(isValidPlan(plan(), l)).toBe(true);
    expect(isValidPlan(plan("forma_other"), l)).toBe(false);
  });
});

describe("validatePromote", () => {
  const base = {
    name: "acme_list_open_issues",
    description: "Compiled shortcut.",
    endpoint_id: "issues.list",
    cluster_id: "list_open_issues",
    params: [{ name: "project_id", type: "string" as const, required: true, describe: "d" }],
    arg_template: { project_id: "$project_id", "filter[status]": "open" },
  };
  const opts = (writesEnabled = false) => ({
    learning: learning(),
    index: INDEX,
    reservedToolNames: ["acme_call", "acme_solve"],
    contextKeys: ["project_id"],
    writesEnabled,
    writesEnvVar: "ACME_MCP_ENABLE_WRITES",
  });

  it("accepts a valid plan and derives write from the catalog", () => {
    const plan = validatePromote(base, opts());
    expect(plan.write).toBe(false);
    expect(plan.title).toBe("list open issues");
  });

  it("rejects reserved names, bad prefixes, baked ids, unknown params, unknown $refs", () => {
    expect(() => validatePromote({ ...base, name: "acme_call" }, opts())).toThrow(/built-in/);
    expect(() => validatePromote({ ...base, name: "other_x" }, opts())).toThrow(
      /Invalid tool name/,
    );
    expect(() =>
      validatePromote({ ...base, arg_template: { project_id: "12345678" } }, opts()),
    ).toThrow(/baked-in id/);
    // Notion ids are 32 hex digits with no hyphens.
    expect(() =>
      validatePromote(
        { ...base, arg_template: { project_id: "59833787c26c4fc1a1e1a7ccf8bdc5a3" } },
        opts(),
      ),
    ).toThrow(/baked-in id/);
    expect(() =>
      validatePromote(
        { ...base, arg_template: { project_id: "59833787-2cf9-4fdf-8782-e53db20768a5" } },
        opts(),
      ),
    ).toThrow(/baked-in id/);
    expect(() => validatePromote({ ...base, arg_template: { nope: "x" } }, opts())).toThrow(
      /not a parameter/,
    );
    expect(() =>
      validatePromote({ ...base, arg_template: { project_id: "$ghost" } }, opts()),
    ).toThrow(/\$ghost/);
  });

  it("refuses write endpoints while writes are disabled, naming the vendor env var", () => {
    try {
      validatePromote({ ...base, endpoint_id: "issues.create" }, opts(false));
      expect.unreachable("should have thrown");
    } catch (err) {
      expect((err as McpKitError).hint).toContain("ACME_MCP_ENABLE_WRITES");
    }
    expect(
      validatePromote(
        { ...base, endpoint_id: "issues.create", arg_template: { project_id: "$project_id" } },
        opts(true),
      ).write,
    ).toBe(true);
  });
});

describe("sampling helpers", () => {
  it("fences the goal with a nonce and strips control characters", () => {
    const fenced = fenceGoal("evil\u0000goal\nline", "NONCE");
    expect(fenced.startsWith("--NONCE--\n")).toBe(true);
    expect(fenced).not.toContain("\u0000");
    expect(fenced).toContain("goal\nline");
  });

  it("samplingSystem is parameterised by vendor and domain", () => {
    expect(samplingSystem("Acme", "a construction ask")).toContain(
      "a construction ask onto ONE Acme",
    );
  });

  it("parseSampleJson takes the LAST balanced object carrying endpoint_id and drops non-primitive args", () => {
    const parsed = parseSampleJson(
      'Thinking {not: "answer"} then: {"endpoint_id":"issues.list","cluster_id":"c","confidence":"high","args":{"a":"1","bad":{"x":1}}}',
    );
    expect(parsed?.endpoint_id).toBe("issues.list");
    expect(parsed?.args).toEqual({ a: "1" });
  });

  it("CLUSTER_ID and slugCluster agree", () => {
    expect(CLUSTER_ID.test(slugCluster("List Open Issues!"))).toBe(true);
  });
});
