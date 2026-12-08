import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HOST_STYLE_TOKEN_MAP, VIEW_LOADING_TOKENS } from "../src/apps/contract/index.js";

/*
 * Some registries serve a version's manifest without `peerDependenciesMeta`
 * (some registries do). npm then treats every peer as required, and an
 * "optional" peer is installed into every consumer: `react` into servers
 * that draw nothing.
 *
 * So the kit lists only peers every consumer needs. What a view needs
 * (`react`, `react-dom`) the view project installs itself, as
 * templates/view/package.json does. The view's tokens ship inside the kit
 * (`@ryanhelms/mcp-kit/view/tokens.css`), so they need no package at all.
 */

const root = join(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};

describe("package.json peers", () => {
  it("declares no optional peer, because the registry drops the flag", () => {
    expect(pkg.peerDependenciesMeta ?? {}).toEqual({});
  });

  it("lists only peers every consumer needs", () => {
    expect(Object.keys(pkg.peerDependencies ?? {}).sort()).toEqual([
      "@modelcontextprotocol/sdk",
      "zod",
    ]);
  });
});

/*
 * Servers read the migration notes from
 * node_modules/@ryanhelms/mcp-kit/docs/migrations/.
 */
describe("package.json files", () => {
  it("ships the migration notes", () => {
    const files = (
      JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { files: string[] }
    ).files;
    expect(files).toContain("docs/migrations");
  });
});

describe("view/tokens.css", () => {
  it("tokens.css is self-contained and defines every adapter and loading token in light and dark", () => {
    const css = readFileSync(join(root, "src", "view", "tokens.css"), "utf8");
    expect(css).not.toMatch(/@import/);
    const dark = css.slice(css.indexOf(':root[data-theme="dark"] {'));
    expect(dark.length).toBeLessThan(css.length);
    const light = css.slice(0, css.length - dark.length);
    const tokens = new Set<string>([
      ...Object.values(HOST_STYLE_TOKEN_MAP).flat(),
      ...VIEW_LOADING_TOKENS,
    ]);
    for (const name of tokens) {
      expect(light, name).toMatch(new RegExp(`${name}\\s*:`));
    }
    // Every colour the light theme sets has a dark value too.
    for (const name of ["--surface-page", "--text-body", "--text-muted", "--brand-primary"]) {
      expect(dark, name).toMatch(new RegExp(`${name}\\s*:`));
    }
    // A token reads its host variable, never the other way round.
    for (const host of Object.keys(HOST_STYLE_TOKEN_MAP).filter((h) => !tokens.has(h))) {
      expect(css, host).not.toMatch(new RegExp(`^\\s*${host}\\s*:`, "m"));
    }
  });
});
