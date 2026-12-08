import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { moduleSpecifiers } from "./helpers.js";

/*
 * A host takes @ryanhelms/mcp-kit/apps/contract
 * and must get nothing else with it. The source imports nothing
 * (test/contract.test.ts), but that is not enough: tsup splits shared code
 * into chunks, and a split build turns this entry into a re-export of a chunk
 * the apps and view entries also use. So this reads what is published.
 *
 * npm test builds first (the pretest script), so dist/ is never stale here.
 */

const root = join(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  exports: Record<string, { types: string; default: string }>;
};
const entry = pkg.exports["./apps/contract"];

describe("apps/contract as published", () => {
  it("is the ./apps/contract export", () => {
    expect(entry).toEqual({
      types: "./dist/apps/contract/index.d.ts",
      default: "./dist/apps/contract/index.js",
    });
  });

  it("dist/apps/contract/index.js imports nothing at all", () => {
    const file = join(root, entry!.default);
    expect(existsSync(file), `${file} is missing: run npm run build`).toBe(true);
    expect(moduleSpecifiers(file)).toEqual([]);
  });

  it("dist/apps/contract/index.d.ts imports nothing either", () => {
    const file = join(root, entry!.types);
    expect(existsSync(file), `${file} is missing: run npm run build`).toBe(true);
    expect(moduleSpecifiers(file)).toEqual([]);
  });

  it("still carries the contract, so an empty file cannot pass", async () => {
    const mod = (await import(pathToFileURL(join(root, entry!.default)).href)) as Record<
      string,
      unknown
    >;
    expect(mod.MCP_APPS_ACTIVITY_TYPE).toBe("mcp-apps");
    expect(mod.MCP_APP_MIME_TYPE).toBe("text/html;profile=mcp-app");
    expect(Object.keys(mod).sort()).toEqual(
      [
        "VIEW_META_KEY",
        "APP_CALL_DEADLINE_MS",
        "CALLING_VIEW_ARG_META_KEY",
        "HOST_STYLE_TOKEN_MAP",
        "MCP_APPS_ACTIVITY_CONTENT_SCHEMA",
        "MCP_APPS_ACTIVITY_TYPE",
        "MCP_APP_MIME_TYPE",
        "MCP_UI_STYLE_VARIABLES",
        "VIEW_INVARIANT_RESULT_SCHEMA",
        "VIEW_INVARIANT_RULES",
        "VIEW_LOADING_TOKENS",
      ].sort(),
    );
  });
});
