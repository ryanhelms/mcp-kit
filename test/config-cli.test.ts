import { describe, expect, it } from "vitest";
import {
  defineSettings,
  runConfigCli,
  type AppConfigClientLike,
  type AppConfigItem,
  type AppConfigWriterLike,
  type ConfigCliIo,
} from "../src/config/index.js";

/* `mcp-kit-config`. The store is a fake; nothing reaches Azure. */

const SERVICE = "acme-mcp";
const OID = "11111111-2222-4333-8444-555555555555";
const SECRET_URI = "https://kv-test.vault.azure.net/secrets/acme-webhook";

const manifest = defineSettings([
  {
    name: "ACME_LOG_LEVEL",
    type: "enum",
    values: ["error", "warn", "info", "debug"],
    default: "info",
    required: false,
    secret: false,
  },
  { name: "ACME_PAGE_SIZE", type: "int", default: 50, required: false, secret: false },
  {
    name: "ACME_ENABLE_WRITES",
    type: "bool",
    default: false,
    required: false,
    secret: false,
    strict: true,
  },
  { name: "ACME_WEBHOOK_SECRET", type: "string", required: false, secret: true },
  { name: "ACME_PLUGIN_TOKEN", type: "string", required: false, secret: false, source: "env" },
]);

function fakeJwt(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none" })}.${b64(claims)}.sig`;
}

const item = (
  name: string,
  value: string,
  label?: string,
  contentType?: string,
): AppConfigItem => ({
  key: `${SERVICE}/${name}`,
  value,
  ...(label ? { label } : {}),
  ...(contentType ? { contentType } : {}),
});

const FULL_SHARED = [
  item("ACME_LOG_LEVEL", "debug"),
  item("ACME_PAGE_SIZE", ""),
  item("ACME_ENABLE_WRITES", "false"),
  item(
    "ACME_WEBHOOK_SECRET",
    JSON.stringify({ uri: SECRET_URI }),
    undefined,
    "application/vnd.microsoft.appconfig.keyvaultref+json;charset=utf-8",
  ),
];

function store(shared: AppConfigItem[], labelled: AppConfigItem[] = []): AppConfigClientLike {
  return {
    async *listSettings({ labelFilter }) {
      for (const i of labelFilter === "\0"
        ? shared
        : labelled.filter((l) => l.label === labelFilter))
        yield i;
    },
  };
}

function writer() {
  const writes: string[] = [];
  const w: AppConfigWriterLike = {
    async setSetting({ key, label, value }) {
      writes.push(`SET ${key} @${label} = ${value}`);
    },
    async deleteSetting({ key, label }) {
      writes.push(`DEL ${key} @${label}`);
    },
  };
  return { w, writes };
}

const LOCAL_ENV = {
  AZURE_APPCONFIG_ENDPOINT: "https://appcs-test.azconfig.io",
  AZURE_APPCONFIG_ACCESS_TOKEN: fakeJwt({ oid: OID }),
};

async function cli(argv: string[], io: Partial<ConfigCliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runConfigCli(argv, {
    env: LOCAL_ENV,
    loadManifest: async () => manifest,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...io,
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("mcp-kit-config diff", () => {
  it("lists a changed value and exits 0; a blank or default value is not listed", async () => {
    const r = await cli(["diff", "m.js", "--service", SERVICE], {
      client: store(FULL_SHARED, [item("ACME_PAGE_SIZE", "10", `dev:${OID}`)]),
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain('ACME_LOG_LEVEL  "debug"  (default "info")');
    expect(r.out).not.toMatch(/ACME_PAGE_SIZE {2}\(blank/);
    expect(r.out).not.toMatch(/^ {2}ACME_ENABLE_WRITES/m);
    expect(r.out).toContain(`Your overrides at label dev:${OID}:`);
    expect(r.out).toContain('ACME_PAGE_SIZE  "10"  (shared "50")');
  });

  it("shows a secret by name only: no value, no reference target", async () => {
    const r = await cli(["diff", "m.js", "--service", SERVICE], { client: store(FULL_SHARED) });
    expect(r.out).toContain("ACME_WEBHOOK_SECRET  set (secret, not shown)");
    expect(r.out).not.toContain("kv-test");
    expect(r.out).not.toContain("acme-webhook");
  });
});

describe("mcp-kit-config diff: references", () => {
  it("never prints a Key Vault reference, whatever the setting's declared type", async () => {
    const ref = (name: string, label?: string) =>
      item(
        name,
        JSON.stringify({ uri: SECRET_URI }),
        label,
        "application/vnd.microsoft.appconfig.keyvaultref+json;charset=utf-8",
      );
    const r = await cli(["diff", "m.js", "--service", SERVICE], {
      client: store(
        [...FULL_SHARED.filter((i) => !i.key.endsWith("ACME_LOG_LEVEL")), ref("ACME_LOG_LEVEL")],
        [ref("ACME_PAGE_SIZE", `dev:${OID}`)],
      ),
    });
    expect(r.out).toContain("ACME_LOG_LEVEL  <key vault reference>");
    expect(r.out).toContain("ACME_PAGE_SIZE  <key vault reference>");
    expect(r.out).not.toContain("kv-test");
    expect(r.out).not.toContain("acme-webhook");
  });

  it("checks a hand-written manifest as defineSettings would", async () => {
    const r = await cli(["diff", "m.js", "--service", SERVICE], {
      client: store(FULL_SHARED),
      loadManifest: async () => ({
        settings: [{ name: "ACME_X", type: "bool", required: false, secret: false, strict: true }],
      }),
    });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/strict and needs a default/);
  });
});

describe("mcp-kit-config diff --keys", () => {
  const keys = (shared: AppConfigItem[]) =>
    cli(["diff", "m.js", "--service", SERVICE, "--keys"], { client: store(shared) });

  it("passes when every store setting has a shared key, and an env-only setting has none", async () => {
    const r = await keys(FULL_SHARED);
    expect(r.code).toBe(0);
  });

  it("fails on a missing shared key", async () => {
    const r = await keys(FULL_SHARED.filter((i) => !i.key.endsWith("ACME_PAGE_SIZE")));
    expect(r.code).toBe(1);
    expect(r.out).toContain("missing: acme-mcp/ACME_PAGE_SIZE");
  });

  it("fails on an extra shared key no setting names", async () => {
    const r = await keys([...FULL_SHARED, item("ACME_RETIRED", "x")]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("extra: acme-mcp/ACME_RETIRED");
  });

  it("ignores labelled values", async () => {
    const r = await cli(["diff", "m.js", "--service", SERVICE, "--keys"], {
      client: store(FULL_SHARED, [item("ACME_OTHER", "x", `dev:${OID}`)]),
    });
    expect(r.code).toBe(0);
  });
});

describe("mcp-kit-config set and unset", () => {
  it("set writes only the caller's own label", async () => {
    const { w, writes } = writer();
    const r = await cli(["set", "m.js", "--service", SERVICE, "ACME_LOG_LEVEL", "debug"], {
      writer: w,
    });
    expect(r.code).toBe(0);
    expect(writes).toEqual([`SET acme-mcp/ACME_LOG_LEVEL @dev:${OID} = debug`]);
  });

  it("unset removes the caller's own label", async () => {
    const { w, writes } = writer();
    const r = await cli(["unset", "m.js", "--service", SERVICE, "ACME_LOG_LEVEL"], { writer: w });
    expect(r.code).toBe(0);
    expect(writes).toEqual([`DEL acme-mcp/ACME_LOG_LEVEL @dev:${OID}`]);
  });

  it.each([
    ["a strict setting", ["ACME_ENABLE_WRITES", "true"], /strict/],
    ["a secret", ["ACME_WEBHOOK_SECRET", "x"], /secret/],
    ["an env-only setting", ["ACME_PLUGIN_TOKEN", "x"], /env-only/],
    ["an unknown name", ["ACME_NOPE", "x"], /not a setting/],
    ["an invalid value", ["ACME_LOG_LEVEL", "verbose"], /must be one of/],
  ])("set refuses %s", async (_what, args, message) => {
    const { w, writes } = writer();
    const r = await cli(["set", "m.js", "--service", SERVICE, ...args], { writer: w });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(message);
    expect(writes).toEqual([]);
  });

  it("set is refused when deployed", async () => {
    const { w, writes } = writer();
    const r = await cli(["set", "m.js", "--service", SERVICE, "ACME_LOG_LEVEL", "debug"], {
      writer: w,
      env: {
        KUBERNETES_SERVICE_HOST: "10.0.0.1",
        ENVIRONMENT: "dev",
        AZURE_APPCONFIG_ENDPOINT: "https://appcs-test.azconfig.io",
      },
    });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/refused when deployed/);
    expect(writes).toEqual([]);
  });

  it("set without a developer (no token) is refused", async () => {
    const { w, writes } = writer();
    const r = await cli(["set", "m.js", "--service", SERVICE, "ACME_LOG_LEVEL", "debug"], {
      writer: w,
      env: { AZURE_APPCONFIG_ENDPOINT: "https://appcs-test.azconfig.io" },
    });
    expect(r.code).toBe(2);
    expect(writes).toEqual([]);
  });

  it("usage errors exit 2", async () => {
    expect((await cli([])).code).toBe(2);
    expect((await cli(["set", "m.js", "ACME_LOG_LEVEL"])).code).toBe(2);
  });
});
