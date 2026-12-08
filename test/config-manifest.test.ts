import { describe, expect, it } from "vitest";
import {
  appConfigKey,
  ConfigUnavailableError,
  defineSettings,
  developerLabel,
  isKeyVaultReference,
  isUnsetValue,
  parseLastGoodRecord,
  redisKey,
  serialiseLastGood,
  validateSettings,
  type SettingSpec,
} from "../src/config/index.js";
import { loadServerEnv, McpKitError, serverEnvNames } from "../src/util/index.js";

/*
 * The manifest format, its validation, the naming helpers
 * and the Redis last-good record. Pure functions, no network.
 */

const REF = "https://kv-example-local.vault.azure.net/secrets/atlassian-webhook-secret";

const manifest = defineSettings([
  {
    name: "ACME_MCP_LOG_LEVEL",
    type: "enum",
    values: ["error", "warn", "info", "debug"],
    default: "info",
    required: false,
    secret: false,
  },
  {
    name: "ACME_MCP_HTTP_PORT",
    type: "int",
    min: 1,
    max: 65535,
    default: 3000,
    required: false,
    secret: false,
  },
  {
    name: "ACME_MCP_ENABLE_WRITES",
    type: "bool",
    default: false,
    required: false,
    secret: false,
    strict: true,
  },
  { name: "ACME_MCP_SITES", type: "csv", required: false, secret: false },
  { name: "ACME_MCP_PUBLIC_URL", type: "url", required: true, secret: false },
  { name: "ACME_MCP_WEBHOOK_SECRET", type: "string", required: true, secret: true },
  {
    name: "ACME_MCP_OAUTH_CLIENT_SECRET",
    type: "string",
    required: false,
    secret: true,
    source: "env",
  },
  // An env-only setting that is not a secret, so the record's env-only rule
  // is tested on its own and not masked by the secret rule.
  { name: "ACME_MCP_CALLBACK_PORT", type: "int", required: false, secret: false, source: "env" },
]);

const good = {
  ACME_MCP_PUBLIC_URL: "https://acme.example",
  ACME_MCP_WEBHOOK_SECRET: "s3cr3t-value",
};

describe("defineSettings", () => {
  it("returns the settings in order", () => {
    expect(manifest.settings.map((s) => s.name)).toContain("ACME_MCP_SITES");
  });

  const base: SettingSpec = { name: "ACME_X", type: "string", required: false, secret: false };
  it.each<[string, SettingSpec[]]>([
    ["a duplicate name", [base, base]],
    ["a name that is not an environment variable name", [{ ...base, name: "acme-x" }]],
    ["an enum with no values", [{ ...base, type: "enum" }]],
    ["a default of the wrong type", [{ ...base, type: "int", default: "3" }]],
    ["a csv default that is not a list", [{ ...base, type: "csv", default: "a,b" }]],
    ["an int default outside its bounds", [{ ...base, type: "int", max: 10, default: 11 }]],
    [
      "a default outside an enum's values",
      [{ ...base, type: "enum", values: ["a"], default: "b" }],
    ],
    ["a secret with a default", [{ ...base, secret: true, default: "x" }]],
    ["a strict setting with no default", [{ ...base, type: "bool", strict: true }]],
    ["a strict secret", [{ ...base, secret: true, strict: true, default: "x" }]],
    [
      "a strict env-only setting",
      [{ ...base, type: "bool", strict: true, default: false, source: "env" }],
    ],
  ])("refuses %s", (_label, specs) => {
    expect(() => defineSettings(specs)).toThrow(McpKitError);
  });
});

describe("validateSettings", () => {
  it("coerces each type and applies defaults", () => {
    const result = validateSettings(manifest, {
      ...good,
      ACME_MCP_HTTP_PORT: " 8080 ",
      ACME_MCP_ENABLE_WRITES: "true",
      ACME_MCP_SITES: "a, b,,c",
      ACME_MCP_LOG_LEVEL: "debug",
    });
    expect(result.ok).toBe(true);
    expect(result.values).toMatchObject({
      ACME_MCP_HTTP_PORT: 8080,
      ACME_MCP_ENABLE_WRITES: true,
      ACME_MCP_SITES: ["a", "b", "c"],
      ACME_MCP_LOG_LEVEL: "debug",
      ACME_MCP_PUBLIC_URL: "https://acme.example",
      ACME_MCP_WEBHOOK_SECRET: "s3cr3t-value",
    });
    expect(validateSettings(manifest, good).values).toMatchObject({
      ACME_MCP_HTTP_PORT: 3000,
      ACME_MCP_ENABLE_WRITES: false,
      ACME_MCP_LOG_LEVEL: "info",
    });
  });

  it.each([
    ["ACME_MCP_HTTP_PORT", "80a"],
    ["ACME_MCP_HTTP_PORT", "1e5"],
    ["ACME_MCP_HTTP_PORT", "70000"],
    ["ACME_MCP_HTTP_PORT", "0"],
    ["ACME_MCP_ENABLE_WRITES", "TRUE"],
    ["ACME_MCP_ENABLE_WRITES", "1"],
    ["ACME_MCP_LOG_LEVEL", "verbose"],
    ["ACME_MCP_PUBLIC_URL", "not a url"],
    ["ACME_MCP_PUBLIC_URL", "ftp://acme.example"],
  ])("rejects %s=%s, naming the setting", (name, value) => {
    const result = validateSettings(manifest, { ...good, [name]: value });
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([expect.objectContaining({ name, kind: "invalid" })]);
    expect(result.problems[0]!.message).toContain(name);
  });

  it("lists a required setting that is missing", () => {
    const result = validateSettings(manifest, { ACME_MCP_WEBHOOK_SECRET: "x" });
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([
      expect.objectContaining({ name: "ACME_MCP_PUBLIC_URL", kind: "missing" }),
    ]);
  });

  it.each([
    ["TRUE", "an upper-case word"],
    ["1", "a number"],
    ["yes", "a lower-case word"],
    ["True", "a mixed-case word"],
    ["on!", "3 characters"],
  ])("a bool given %s names the setting, the shape and the accepted values", (value, shape) => {
    const r = validateSettings(manifest, { ...good, ACME_MCP_ENABLE_WRITES: value });
    expect(r.problems[0]!.message).toBe(
      `ACME_MCP_ENABLE_WRITES must be exactly "true" or "false" (lower case); got ${shape}`,
    );
  });

  it("a secret bool gives no shape", () => {
    const m = defineSettings([{ name: "ACME_B", type: "bool", required: false, secret: true }]);
    expect(validateSettings(m, { ACME_B: "TRUE" }).problems[0]!.message).not.toMatch(/got/);
  });

  it("never puts a value in a problem message", () => {
    const result = validateSettings(manifest, {
      ...good,
      ACME_MCP_HTTP_PORT: "sekrit-port",
      ACME_MCP_WEBHOOK_SECRET: { keyVaultReference: "not-a-vault-uri" },
    });
    expect(JSON.stringify(result.problems)).not.toMatch(/sekrit|not-a-vault-uri/);
  });

  it("keeps a secret's Key Vault reference apart from the values", () => {
    const result = validateSettings(manifest, {
      ...good,
      ACME_MCP_WEBHOOK_SECRET: { keyVaultReference: REF },
    });
    expect(result.ok).toBe(true);
    expect(result.references).toEqual({ ACME_MCP_WEBHOOK_SECRET: REF });
    expect(result.values).not.toHaveProperty("ACME_MCP_WEBHOOK_SECRET");
  });

  it("refuses a reference for a setting that is not a secret, and a reference that is not a vault URI", () => {
    expect(
      validateSettings(manifest, { ...good, ACME_MCP_PUBLIC_URL: { keyVaultReference: REF } }).ok,
    ).toBe(false);
    expect(
      validateSettings(manifest, {
        ...good,
        ACME_MCP_WEBHOOK_SECRET: { keyVaultReference: "https://evil.example/secrets/x" },
      }).ok,
    ).toBe(false);
  });

  it("from the store: reports unknown keys and ignores env-only names, without failing", () => {
    const result = validateSettings(
      manifest,
      { ...good, ACME_MCP_TYPO: "1", ACME_MCP_OAUTH_CLIENT_SECRET: "leaked" },
      { from: "store" },
    );
    expect(result.ok).toBe(true);
    expect(result.unknown).toEqual(["ACME_MCP_TYPO"]);
    expect(result.envOnlyIgnored).toEqual(["ACME_MCP_OAUTH_CLIENT_SECRET"]);
    expect(result.values).not.toHaveProperty("ACME_MCP_OAUTH_CLIENT_SECRET");
  });

  it("from env: reads env-only settings and never reports the rest of the environment", () => {
    const result = validateSettings(manifest, {
      ...good,
      PATH: "/usr/bin",
      ACME_MCP_OAUTH_CLIENT_SECRET: "x",
    });
    expect(result.unknown).toEqual([]);
    expect(result.values.ACME_MCP_OAUTH_CLIENT_SECRET).toBe("x");
  });

  it("treats an empty or whitespace value as unset", () => {
    const result = validateSettings(manifest, { ...good, ACME_MCP_HTTP_PORT: "  " });
    expect(result.values.ACME_MCP_HTTP_PORT).toBe(3000);
  });
});

/*
 * Terraform creates a store key with an empty value where the
 * manifest default applies (a key cannot be both absent and managed). So a
 * blank value means "use the default" for every type, from every source.
 */
describe("a blank value is unset, for every type and every source", () => {
  const types = [
    ["string", { type: "string" }, "abc"],
    ["int", { type: "int" }, 7],
    ["bool", { type: "bool" }, true],
    ["enum", { type: "enum", values: ["a", "b"] }, "b"],
    ["csv", { type: "csv" }, ["x"]],
    ["url", { type: "url" }, "https://d.example"],
  ] as const;

  for (const [label, shape, fallback] of types) {
    for (const from of ["store", "redis", "env"] as const) {
      it(`${label} from ${from}: blank gives the default, or missing when required`, () => {
        const withDefault = defineSettings([
          { name: "ACME_X", ...shape, default: fallback, required: false, secret: false },
        ]);
        const required = defineSettings([
          { name: "ACME_X", ...shape, required: true, secret: false },
        ]);
        for (const blank of ["", "   "]) {
          const a = validateSettings(withDefault, { ACME_X: blank }, { from });
          expect(a.ok).toBe(true);
          expect(a.values.ACME_X).toEqual(fallback);
          const b = validateSettings(required, { ACME_X: blank }, { from });
          expect(b.problems).toEqual([
            expect.objectContaining({ name: "ACME_X", kind: "missing" }),
          ]);
        }
      });
    }
  }

  it("a blank developer-labelled value is no override, so the shared value is used", () => {
    const spec = {
      name: "ACME_X",
      type: "int",
      default: 1,
      required: false,
      secret: false,
    } as const;
    // The store read picks the label only when isUnsetValue says it holds a value.
    const pick = (label: string | undefined, shared: string | undefined) =>
      isUnsetValue(spec, label) ? shared : label;
    const m = defineSettings([spec]);
    expect(validateSettings(m, { ACME_X: pick("  ", "5") }, { from: "store" }).values.ACME_X).toBe(
      5,
    );
    expect(validateSettings(m, { ACME_X: pick("9", "5") }, { from: "store" }).values.ACME_X).toBe(
      9,
    );
    expect(isUnsetValue(spec, undefined)).toBe(true);
    expect(isUnsetValue(spec, { keyVaultReference: REF })).toBe(false);
  });
});

describe("allowEmpty", () => {
  const m = defineSettings([
    {
      name: "ACME_PREFIX",
      type: "string",
      default: "x-",
      required: false,
      secret: false,
      allowEmpty: true,
    },
    {
      name: "ACME_LIST",
      type: "csv",
      default: ["a"],
      required: false,
      secret: false,
      allowEmpty: true,
    },
  ]);

  it("keeps a blank value as a real empty value, and an absent one still takes the default", () => {
    expect(
      validateSettings(m, { ACME_PREFIX: "", ACME_LIST: " " }, { from: "store" }).values,
    ).toEqual({
      ACME_PREFIX: "",
      ACME_LIST: [],
    });
    expect(validateSettings(m, {}).values).toEqual({ ACME_PREFIX: "x-", ACME_LIST: ["a"] });
  });

  it("makes a blank developer-labelled value an override", () => {
    expect(isUnsetValue(m.settings[0]!, "")).toBe(false);
  });

  it("round-trips an empty value through the Redis record", () => {
    const v = validateSettings(m, { ACME_PREFIX: "", ACME_LIST: "" }, { from: "store" });
    const record = parseLastGoodRecord(
      serialiseLastGood(m, {
        service: "acme",
        environment: "local",
        fetchedAt: "t",
        etag: "e",
        ...v,
      }),
    );
    expect(validateSettings(m, record.values, { from: "redis" }).values).toEqual(v.values);
  });

  it.each(["int", "bool", "url"] as const)("is refused on %s", (type) => {
    expect(() =>
      defineSettings([{ name: "ACME_X", type, required: false, secret: false, allowEmpty: true }]),
    ).toThrow(/allows empty/);
  });
});

/*
 * ATLASSIAN_WEBHOOK_URL: the shared value is empty and means "register
 * nothing". Decided: that is "unset", not allowEmpty. The setting is a url
 * with no default and not required, so a blank value gives no value at all,
 * which is what "register nothing" needs; a developer's labelled tunnel URL
 * overrides it, and a blank label falls through to the shared blank.
 */
describe("ATLASSIAN_WEBHOOK_URL is unset when blank", () => {
  const m = defineSettings([
    { name: "ATLASSIAN_WEBHOOK_URL", type: "url", required: false, secret: false },
  ]);

  it("gives no value for the shared blank, from every source", () => {
    for (const from of ["store", "redis", "env"] as const) {
      const r = validateSettings(m, { ATLASSIAN_WEBHOOK_URL: "" }, { from });
      expect(r.ok).toBe(true);
      expect(r.values).not.toHaveProperty("ATLASSIAN_WEBHOOK_URL");
    }
  });

  it("takes a developer's tunnel URL, and a blank label falls through to the shared blank", () => {
    const spec = m.settings[0]!;
    expect(isUnsetValue(spec, "")).toBe(true);
    const r = validateSettings(m, {
      ATLASSIAN_WEBHOOK_URL: "https://dev-tunnel.trycloudflare.com",
    });
    expect(r.values.ATLASSIAN_WEBHOOK_URL).toBe("https://dev-tunnel.trycloudflare.com");
  });
});

describe("naming", () => {
  it("gives the documented strings", () => {
    expect(appConfigKey("acme-mcp", "ACME_MCP_LOG_LEVEL")).toBe("acme-mcp/ACME_MCP_LOG_LEVEL");
    expect(developerLabel("0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0")).toBe(
      "dev:0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0",
    );
    expect(redisKey("local", "acme-mcp")).toBe("config:v1:local:acme-mcp");
    expect(redisKey("dev", "acme-agent")).toBe("config:v1:dev:acme-agent");
  });

  it("refuses names that would escape their namespace", () => {
    expect(() => appConfigKey("a/b", "X")).toThrow();
    expect(() => appConfigKey("svc", "x/y")).toThrow();
    expect(() => developerLabel("*")).toThrow();
    expect(() => developerLabel("not-an-oid")).toThrow();
    expect(() => redisKey("staging" as "dev", "svc")).toThrow();
    expect(() => redisKey("local", "svc:other")).toThrow();
  });
});

describe("the Redis last-good record", () => {
  const input = {
    service: "acme-mcp",
    environment: "local" as const,
    developer: "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0",
    fetchedAt: "2026-11-19T12:00:00.000Z",
    etag: "W/abc",
  };

  it("never contains a resolved secret or an env-only value", () => {
    const validated = validateSettings(manifest, {
      ...good,
      ACME_MCP_OAUTH_CLIENT_SECRET: "env-only-value",
      ACME_MCP_CALLBACK_PORT: "33123",
    });
    expect(validated.values.ACME_MCP_CALLBACK_PORT).toBe(33123);
    const bytes = serialiseLastGood(manifest, { ...input, ...validated });
    expect(bytes).not.toContain("s3cr3t-value");
    expect(bytes).not.toContain("env-only-value");
    expect(bytes).not.toContain("ACME_MCP_OAUTH_CLIENT_SECRET");
    expect(bytes).not.toContain("ACME_MCP_CALLBACK_PORT");
  });

  it("keeps a secret as its reference URI and round-trips through validation", () => {
    const validated = validateSettings(manifest, {
      ...good,
      ACME_MCP_WEBHOOK_SECRET: { keyVaultReference: REF },
      ACME_MCP_SITES: "a,b",
      ACME_MCP_ENABLE_WRITES: "true",
    });
    const record = parseLastGoodRecord(serialiseLastGood(manifest, { ...input, ...validated }));
    expect(record).toMatchObject({ v: 1, ...input });
    expect(record.values.ACME_MCP_WEBHOOK_SECRET).toEqual({ keyVaultReference: REF });
    const again = validateSettings(manifest, record.values, { from: "redis" });
    expect(again.ok).toBe(true);
    expect(again.values).toEqual(validated.values);
    expect(again.references).toEqual(validated.references);
  });

  it("omits the developer when there is none", () => {
    const { developer: _d, ...rest } = input;
    const validated = validateSettings(manifest, good);
    expect(
      parseLastGoodRecord(serialiseLastGood(manifest, { ...rest, ...validated })),
    ).not.toHaveProperty("developer");
  });

  it.each([
    ["not JSON", "{"],
    [
      "another version",
      JSON.stringify({
        v: 2,
        service: "s",
        environment: "local",
        fetchedAt: "x",
        etag: "e",
        values: {},
      }),
    ],
    [
      "a bad environment",
      JSON.stringify({
        v: 1,
        service: "s",
        environment: "qa",
        fetchedAt: "x",
        etag: "e",
        values: {},
      }),
    ],
    [
      "a non-string value",
      JSON.stringify({
        v: 1,
        service: "s",
        environment: "local",
        fetchedAt: "x",
        etag: "e",
        values: { A: 1 },
      }),
    ],
  ])("refuses a record that is %s", (_label, text) => {
    expect(() => parseLastGoodRecord(text)).toThrow(McpKitError);
  });
});

describe("ConfigUnavailableError", () => {
  it("names every source and reason", () => {
    const err = new ConfigUnavailableError("acme-mcp", [
      { source: "app-configuration", reason: "unreachable", detail: "connect ECONNREFUSED" },
      { source: "redis", reason: "not-found" },
      { source: "env", reason: "invalid", detail: "ACME_MCP_PUBLIC_URL is missing" },
    ]);
    expect(err).toBeInstanceOf(McpKitError);
    expect(err.message).toMatch(/app-configuration: unreachable/);
    expect(err.message).toMatch(/redis: not-found/);
    expect(err.message).toMatch(/env: invalid.*ACME_MCP_PUBLIC_URL/);
    expect(err.attempts).toHaveLength(3);
  });
});

describe("isKeyVaultReference", () => {
  it("accepts only the reference object shape", () => {
    expect(isKeyVaultReference({ keyVaultReference: REF })).toBe(true);
    expect(isKeyVaultReference(REF)).toBe(false);
    expect(isKeyVaultReference(undefined)).toBe(false);
  });
});

describe("serverEnvNames", () => {
  it("is exactly the ten names the store's Terraform key list was built from", () => {
    expect(serverEnvNames("ACME_MCP")).toEqual([
      "ACME_MCP_TRANSPORT",
      "ACME_MCP_HTTP_AUTH",
      "ACME_MCP_HTTP_PORT",
      "ACME_MCP_LOG_LEVEL",
      "ACME_MCP_ENABLE_WRITES",
      "ACME_MCP_ENABLE_SAMPLING",
      "ACME_MCP_COMPILED_DIR",
      "ACME_MCP_INTENT_LOG",
      "ACME_MCP_COMPILED_CAP",
      "ACME_MCP_PROMOTE_AFTER",
    ]);
  });

  it("equals the variables loadServerEnv reads under the prefix", () => {
    const read = new Set<string>();
    const env = new Proxy({} as NodeJS.ProcessEnv, {
      get(_target, key) {
        if (typeof key === "string") read.add(key);
        return undefined;
      },
    });
    loadServerEnv({ prefix: "ACME_MCP", toolPrefix: "acme", appDirName: ".acme-mcp", env });
    const prefixed = [...read].filter((k) => k.startsWith("ACME_MCP_")).sort();
    expect([...serverEnvNames("ACME_MCP")].sort()).toEqual(prefixed);
  });
});
