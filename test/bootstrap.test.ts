import { describe, expect, it } from "vitest";
import { KIT_NAME } from "../src/index.js";
import { readFileSync } from "node:fs";

describe("bootstrap", () => {
  it("package name and export agree", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      name: string;
      publishConfig?: { access?: string; registry?: string };
    };
    expect(pkg.name).toBe(KIT_NAME);
    expect(pkg.publishConfig?.registry).toBe("https://npm.pkg.github.com");
    expect(pkg.publishConfig?.access).toBe("restricted");
  });
});
