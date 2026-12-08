import { readdirSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import {
  VIEW_META_KEY,
  HOST_STYLE_TOKEN_MAP,
  MCP_UI_STYLE_VARIABLES,
  MCP_APPS_ACTIVITY_CONTENT_SCHEMA,
  MCP_APPS_ACTIVITY_TYPE,
  MCP_APP_MIME_TYPE,
  VIEW_INVARIANT_RESULT_SCHEMA,
  VIEW_INVARIANT_RULES,
  type McpAppsActivityContent,
  type ViewInvariantResult,
} from "../src/apps/contract/index.js";
import { moduleSpecifiers } from "./helpers.js";

/*
 * @ryanhelms/mcp-kit/apps/contract is what a host takes from the kit — types
 * and JSON Schema only. A host may keep one zod in the browser or be on a
 * different zod major, so the contract must import nothing at all.
 */

const validator = new AjvJsonSchemaValidator();

const activity: McpAppsActivityContent = {
  resourceUri: "ui://acme/issue_board/v1",
  serverId: "acme",
  serverHash: "3f2a",
  toolInput: { project_id: "p1" },
  result: {
    content: [{ type: "text", text: "3 open issues." }],
    structuredContent: { rows: [] },
    _meta: { rateLimit: { remaining: 9 } },
  },
};

describe("contract: the mcp-apps activity content", () => {
  const check = validator.getValidator(MCP_APPS_ACTIVITY_CONTENT_SCHEMA as object);

  it("accepts the content with a serverHash", () => {
    expect(check(activity).valid).toBe(true);
  });

  it("accepts the content without serverHash, as a host may emit it", () => {
    const { serverHash: _drop, ...noHash } = activity;
    expect(check(noHash).valid).toBe(true);
  });

  it("accepts content cut to the host's wire limit: truncated and the full size in bytes", () => {
    const { serverHash: _drop, ...noHash } = activity;
    // A host's cut: one text block, no structuredContent, no _meta.
    const cut: McpAppsActivityContent = {
      ...noHash,
      result: { content: [{ type: "text", text: "3 open iss" }] },
      truncated: true,
      bytes: 70_211,
    };
    expect(check(cut).valid).toBe(true);
    expect(check({ ...cut, bytes: 0 }).valid).toBe(true);
  });

  it("refuses truncated other than true, and bytes that is not a whole number of zero or more", () => {
    expect(check({ ...activity, truncated: false }).valid).toBe(false);
    expect(check({ ...activity, truncated: "yes" }).valid).toBe(false);
    expect(check({ ...activity, truncated: true, bytes: -1 }).valid).toBe(false);
    expect(check({ ...activity, truncated: true, bytes: 1.5 }).valid).toBe(false);
    expect(check({ ...activity, truncated: true, bytes: "70211" }).valid).toBe(false);
  });

  it("refuses a non-ui:// resourceUri, a missing field and a result without content", () => {
    expect(check({ ...activity, resourceUri: "https://x" }).valid).toBe(false);
    for (const field of ["resourceUri", "serverId", "toolInput", "result"] as const) {
      const { [field]: _drop, ...without } = activity;
      expect(check(without).valid, field).toBe(false);
    }
    expect(check({ ...activity, result: { structuredContent: {} } }).valid).toBe(false);
    expect(check({ ...activity, result: { content: [{ text: "no type" }] } }).valid).toBe(false);
  });

  it("names the activity type and the MIME type the host keys on", () => {
    expect(MCP_APPS_ACTIVITY_TYPE).toBe("mcp-apps");
    // The contract's copy of the MIME type must be the one ext-apps writes.
    expect(MCP_APP_MIME_TYPE).toBe(RESOURCE_MIME_TYPE);
    expect(VIEW_META_KEY).toBe("ai.helms/view");
  });
});

describe("contract: the view-invariant result", () => {
  const check = validator.getValidator(VIEW_INVARIANT_RESULT_SCHEMA as object);

  it("accepts a passing and a failing result", () => {
    const ok: ViewInvariantResult = { ok: true, violations: [] };
    const bad: ViewInvariantResult = {
      ok: false,
      violations: [{ rule: "csp-explicit-host", subject: "ui://acme/x/v1", message: "*" }],
    };
    expect(check(ok).valid).toBe(true);
    expect(check(bad).valid).toBe(true);
  });

  it("refuses a rule the kit does not define", () => {
    expect(
      check({ ok: false, violations: [{ rule: "made-up", subject: "x", message: "y" }] }).valid,
    ).toBe(false);
  });

  it("lists every rule once", () => {
    expect(new Set(VIEW_INVARIANT_RULES).size).toBe(VIEW_INVARIANT_RULES.length);
    expect([...VIEW_INVARIANT_RULES].sort()).toEqual(
      [
        "app-only-hidden",
        "csp-explicit-host",
        "data-schema",
        "endpoints",
        "html",
        "model-visible",
        "no-animation",
        "output-schema",
        "pending-skeleton",
        "prefix",
        "summary",
        "unique-name",
        "versioned-uri",
        "write-gate",
        "write-prefix",
      ].sort(),
    );
  });
});

describe("contract: the host style adapter table", () => {
  it("maps only variable names the MCP Apps spec defines", () => {
    const require = createRequire(import.meta.url);
    const schema = require("@modelcontextprotocol/ext-apps/schema.json") as {
      $defs: { McpUiStyleVariableKey: { anyOf: Array<{ const: string }> } };
    };
    const specKeys = new Set(schema.$defs.McpUiStyleVariableKey.anyOf.map((k) => k.const));
    for (const key of Object.keys(HOST_STYLE_TOKEN_MAP)) expect(specKeys, key).toContain(key);
  });

  it("lists exactly the spec's style variables, in ext-apps' order", () => {
    const require = createRequire(import.meta.url);
    const schema = require("@modelcontextprotocol/ext-apps/schema.json") as {
      $defs: { McpUiStyleVariableKey: { anyOf: Array<{ const: string }> } };
    };
    expect([...MCP_UI_STYLE_VARIABLES]).toEqual(
      schema.$defs.McpUiStyleVariableKey.anyOf.map((k) => k.const),
    );
  });
});

describe("contract: dependency-free", () => {
  it("imports nothing, not even a sibling or the apps index, whatever the host's zod", () => {
    const dir = join(import.meta.dirname, "../src/apps/contract");
    for (const file of readdirSync(dir)) {
      expect(moduleSpecifiers(join(dir, file)), file).toEqual([]);
    }
  });
});
