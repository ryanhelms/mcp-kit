import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { moduleSpecifiers } from "./helpers.js";

/*
 * The view must use the project's own React. 0.5.1 dropped `react`
 * from the peers, and tsup externalises only dependencies and peers, so it
 * bundled React into dist/view/react.js (1.9 KB became 68.6 KB). A view then
 * ran two copies of React, and every kit hook threw
 * "Cannot read properties of null (reading 'useContext')". The kit's own
 * tests use a single React, so only the built file shows it.
 *
 * npm test builds first (the pretest script), so dist/ is never stale here.
 */

const dist = join(import.meta.dirname, "..", "dist");

/** Every JS file the build emitted, entries and shared chunks alike. */
function builtFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return builtFiles(path);
    return e.name.endsWith(".js") ? [path] : [];
  });
}

describe("React stays the project's own", () => {
  it("dist/view/react.js imports react rather than containing it", () => {
    const file = join(dist, "view", "react.js");
    expect(moduleSpecifiers(file)).toContain("react");
    expect(readFileSync(file, "utf8").length).toBeLessThan(16 * 1024);
  });

  it("no built file carries React's own source", () => {
    const bundled = builtFiles(dist).filter((file) => {
      const text = readFileSync(file, "utf8");
      return (
        text.includes("__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE") ||
        text.includes("react.production") ||
        text.includes("react.development")
      );
    });
    expect(bundled).toEqual([]);
  });
});
