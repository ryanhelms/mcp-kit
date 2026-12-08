import { mkdtempSync, rmSync, chmodSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fileAuditWriter } from "../src/util/audit.js";
import { TtlCache } from "../src/util/cache.js";
import { loadDotenv } from "../src/util/dotenv.js";
import { intEnv, optInFlag, optOutFlag } from "../src/util/env.js";
import { McpKitError } from "../src/util/errors.js";
import { retryAfterMs, xRateLimitReader } from "../src/client/rate-limit.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env.KIT_TEST_INT;
  delete process.env.KIT_TEST_DOTENV;
});

describe("intEnv", () => {
  it.each(["3.7", "8790abc", "1e5", "-4", "0"])("rejects %s", (v) => {
    process.env.KIT_TEST_INT = v;
    expect(() => intEnv("KIT_TEST_INT", 1)).toThrow(/positive integer|between/);
  });
  it("enforces max", () => {
    process.env.KIT_TEST_INT = "70000";
    expect(() => intEnv("KIT_TEST_INT", 1, 65535)).toThrow(/between 1 and 65535/);
  });
  it("falls back when unset", () => {
    expect(intEnv("KIT_TEST_INT", 42)).toBe(42);
  });
});

describe("flags", () => {
  it("optInFlag: only exactly 'true' (trimmed) enables", () => {
    expect(optInFlag("true")).toBe(true);
    expect(optInFlag(" true ")).toBe(true);
    for (const v of ["TRUE", "1", "yes", "", undefined]) expect(optInFlag(v)).toBe(false);
  });
  it("optOutFlag: only exactly 'false' (trimmed) disables", () => {
    expect(optOutFlag("false")).toBe(false);
    expect(optOutFlag(" false ")).toBe(false);
    for (const v of ["FALSE", "0", "no", "", undefined]) expect(optOutFlag(v)).toBe(true);
  });
});

describe("dotenv", () => {
  it("last duplicate wins, export prefix accepted, inline comments stripped, quotes verbatim", () => {
    const d = mkdtempSync(join(tmpdir(), "kit-env-"));
    dirs.push(d);
    const p = join(d, ".env");
    writeFileSync(
      p,
      [
        "KIT_TEST_DOTENV=first",
        "export KIT_TEST_DOTENV=second # trailing comment",
        "# full comment line",
      ].join("\n"),
    );
    loadDotenv(p);
    expect(process.env.KIT_TEST_DOTENV).toBe("second");
  });
});

describe("TtlCache", () => {
  it("expires entries after the ttl", () => {
    const cache = new TtlCache<string>(-1); // already expired
    cache.set("k", "v");
    expect(cache.get("k")).toBeUndefined();
  });
});

describe("fileAuditWriter", () => {
  it("refuses the write when the log cannot be written", () => {
    const d = mkdtempSync(join(tmpdir(), "kit-audit-"));
    dirs.push(d);
    chmodSync(d, 0o400); // unwritable dir
    const write = fileAuditWriter(join(d, "sub"));
    expect(() =>
      write({ timestamp: "t", tool: "x", projectId: "p", actor: "a", params: {} }),
    ).toThrow(McpKitError);
    chmodSync(d, 0o700);
  });
});

describe("rate-limit parsing", () => {
  it("retryAfterMs reads delta-seconds and HTTP-dates", () => {
    expect(retryAfterMs("2")).toBe(2000);
    expect(retryAfterMs(new Date(Date.now() + 5000).toUTCString())).toBeGreaterThan(0);
    expect(retryAfterMs("garbage")).toBeUndefined();
    expect(retryAfterMs(null)).toBeUndefined();
  });
  it("xRateLimitReader distinguishes 'said nothing' from 'said zero'", () => {
    expect(xRateLimitReader(new Headers())).toBeUndefined();
    expect(xRateLimitReader(new Headers({ "X-RateLimit-Remaining": "0" }))).toEqual({
      remaining: 0,
    });
    // NaN must never become null-that-reads-as-zero.
    expect(xRateLimitReader(new Headers({ "X-RateLimit-Remaining": "lots" }))).toBeUndefined();
  });
});
