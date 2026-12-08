import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * The browser entries stay browser-safe. tsup bundles the
 * kit's own files into each entry and leaves every package import external,
 * so the runtime imports reachable from an entry's source are exactly what a
 * view's bundler will be asked to resolve. This walks them from source, so it
 * runs before the build, as CI's test step does.
 *
 * The kit's own browser code imports no zod. ext-apps' App and AppBridge do
 * import `zod/v4` and the SDK; those resolve to the project's own copies,
 * which the kit declares as peers.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const IMPORT = /^\s*(import|export)\s+(type\s+)?([\s\S]*?)\s*from\s+["']([^"']+)["']/gm;
const SIDE_EFFECT = /^\s*import\s+["']([^"']+)["']/gm;

/** Runtime package imports reachable from one source file, following the kit's own relative imports. */
function runtimeImports(entry: string): { packages: Set<string>; files: Set<string> } {
  const packages = new Set<string>();
  const files = new Set<string>();
  const visit = (file: string) => {
    if (files.has(file)) return;
    files.add(file);
    const source = readFileSync(file, "utf8");
    const found: string[] = [];
    for (const m of source.matchAll(IMPORT)) {
      const typeOnly = m[2] !== undefined;
      const named = m[3] ?? "";
      const braces = /^\{([\s\S]*)\}$/.exec(named.trim());
      const allTypes =
        braces !== null &&
        (braces[1] ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
          .every((s) => s.startsWith("type "));
      if (!typeOnly && !allTypes) found.push(m[4] ?? "");
    }
    for (const m of source.matchAll(SIDE_EFFECT)) found.push(m[1] ?? "");
    for (const spec of found) {
      if (spec.startsWith(".")) visit(join(dirname(file), spec.replace(/\.js$/, ".ts")));
      else packages.add(spec);
    }
  };
  visit(join(root, entry));
  return { packages, files };
}

const NODE = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);

function forbidden(packages: Set<string>): string[] {
  return [...packages].filter(
    (p) => NODE.has(p) || p.startsWith("node:") || p === "zod" || p.startsWith("zod/"),
  );
}

describe("browser entries import nothing Node-only, and zod only through ext-apps", () => {
  it("@ryanhelms/mcp-kit/view imports only ext-apps, which brings the project's zod/v4 and SDK", () => {
    const { packages } = runtimeImports("src/view/index.ts");
    expect(forbidden(packages)).toEqual([]);
    // Not app-with-deps: that build bundles a second copy of zod and the SDK.
    expect([...packages].sort()).toEqual(["@modelcontextprotocol/ext-apps"]);
  });

  it("@ryanhelms/mcp-kit/view/react adds only react", () => {
    const { packages } = runtimeImports("src/view/react.ts");
    expect(forbidden(packages)).toEqual([]);
    // It imports only types from ./index.js, so react is its one runtime import.
    expect([...packages].sort()).toEqual(["react"]);
  });

  it("@ryanhelms/mcp-kit/testing/host runs in a dev page", () => {
    const { packages } = runtimeImports("src/testing/host.ts");
    expect(forbidden(packages)).toEqual([]);
  });

  it("the walk does see a Node import when one is there", () => {
    // The check must be able to fail: the server-side apps module reads files.
    expect(forbidden(runtimeImports("src/apps/index.ts").packages)).not.toEqual([]);
  });
});
