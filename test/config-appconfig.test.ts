import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  APP_CONFIGURATION_SCOPE,
  ConfigReadError,
  configCredentials,
  defineSettings,
  developerFromToken,
  developerLabel,
  KEY_VAULT_SCOPE,
  readAppConfiguration,
  readBootstrapEnv,
  resolveReferences,
  serialiseLastGood,
  staticTokenCredential,
  validateSettings,
  type AppConfigClientLike,
  type AppConfigItem,
  type SecretClientLike,
  type TokenCredentialLike,
} from "../src/config/index.js";
import { McpKitError } from "../src/util/index.js";

/*
 * The App Configuration source, developer labels, Key Vault
 * references and credentials. Every Azure call is a fake: nothing here
 * reaches a real store, vault or identity endpoint.
 */

const OID = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
const OTHER = "11111111-2222-3333-4444-555555555555";
const KV_CT = "application/vnd.microsoft.appconfig.keyvaultref+json;charset=utf-8";
const REF = "https://kv-example-local.vault.azure.net/secrets/acme-webhook-secret";
const ENDPOINT = "https://appcs-example-local.azconfig.io";

const manifest = defineSettings([
  {
    name: "ACME_LOG_LEVEL",
    type: "enum",
    values: ["info", "debug"],
    default: "info",
    required: false,
    secret: false,
  },
  { name: "ACME_JQL", type: "string", required: false, secret: false },
  { name: "ACME_PORT", type: "int", default: 3000, required: false, secret: false },
  {
    name: "ACME_ENABLE_WRITES",
    type: "bool",
    default: false,
    required: false,
    secret: false,
    strict: true,
  },
  { name: "ACME_WEBHOOK_SECRET", type: "string", required: true, secret: true },
  { name: "ACME_CLIENT_SECRET", type: "string", required: false, secret: true, source: "env" },
]);

/** A token-shaped string with an oid claim. Not a real token. */
function fakeJwt(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none" })}.${b64(claims)}.sig`;
}

const item = (key: string, value: string, label?: string, contentType?: string): AppConfigItem => ({
  key,
  value,
  ...(label === undefined ? {} : { label }),
  ...(contentType === undefined ? {} : { contentType }),
  etag: `e-${key}-${label ?? ""}`,
});

/** A fake store that answers label filters as the service does, and records them. */
function fakeStore(items: AppConfigItem[], credential?: TokenCredentialLike) {
  const filters: { keyFilter: string; labelFilter: string }[] = [];
  const tokensSeen: string[] = [];
  const client: AppConfigClientLike = {
    async *listSettings({ keyFilter, labelFilter }) {
      filters.push({ keyFilter, labelFilter });
      if (credential) {
        const t = await credential.getToken(APP_CONFIGURATION_SCOPE);
        if (t) tokensSeen.push(t.token);
      }
      const prefix = keyFilter.endsWith("*") ? keyFilter.slice(0, -1) : keyFilter;
      for (const i of items) {
        const label = i.label ?? "\0";
        if (i.key.startsWith(prefix) && label === labelFilter) yield i;
      }
    },
  };
  return { client, filters, tokensSeen };
}

const shared = [
  item("acme/ACME_LOG_LEVEL", "info"),
  item("acme/ACME_JQL", "project = SHARED"),
  item("acme/ACME_PORT", ""),
  item("acme/ACME_ENABLE_WRITES", "false"),
  item("acme/ACME_WEBHOOK_SECRET", JSON.stringify({ uri: REF }), undefined, KV_CT),
  item("acme-other/ACME_JQL", "project = OTHER-SERVICE"),
  item("other/ACME_JQL", "project = OTHER"),
];

const read = (
  store: ReturnType<typeof fakeStore>,
  opts: { mode?: "local" | "deployed"; developer?: string } = {},
) =>
  readAppConfiguration({
    endpoint: ENDPOINT,
    service: "acme",
    mode: opts.mode ?? "local",
    ...(opts.developer === undefined ? {} : { developer: opts.developer }),
    manifest,
    client: store.client,
  });

let stderr: string[] = [];
const realWrite = process.stderr.write.bind(process.stderr);
beforeEach(() => {
  stderr = [];
  process.stderr.write = ((chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
});
afterEach(() => {
  process.stderr.write = realWrite;
});

describe("readAppConfiguration: the service's own keys", () => {
  it("returns only keys under <service>/, by setting name", async () => {
    const r = await read(fakeStore(shared));
    expect(Object.keys(r.raw).sort()).toEqual([
      "ACME_ENABLE_WRITES",
      "ACME_JQL",
      "ACME_LOG_LEVEL",
      "ACME_PORT",
      "ACME_WEBHOOK_SECRET",
    ]);
    expect(r.raw.ACME_JQL).toBe("project = SHARED");
  });

  it("drops another service's key even if the store returns it", async () => {
    const leaky: AppConfigClientLike = {
      async *listSettings() {
        yield item("other/ACME_JQL", "x");
        yield item("acme/ACME_JQL", "mine");
        // Same length as "acme/", so without the prefix check it would slice
        // to a valid setting name and overwrite ours.
        yield item("zzzz/ACME_JQL", "leaked");
      },
    };
    const r = await readAppConfiguration({
      endpoint: ENDPOINT,
      service: "acme",
      mode: "deployed",
      manifest,
      client: leaky,
    });
    expect(r.raw).toEqual({ ACME_JQL: "mine" });
  });

  it("returns a Key Vault reference as a reference, never a value", async () => {
    const r = await read(fakeStore(shared));
    expect(r.raw.ACME_WEBHOOK_SECRET).toEqual({ keyVaultReference: REF });
  });

  it("never returns an env-only setting, and reports it", async () => {
    const r = await read(fakeStore([...shared, item("acme/ACME_CLIENT_SECRET", "leaked-secret")]));
    expect(r.raw).not.toHaveProperty("ACME_CLIENT_SECRET");
    expect(r.envOnlyIgnored).toEqual(["ACME_CLIENT_SECRET"]);
    expect(JSON.stringify(r)).not.toContain("leaked-secret");
  });

  it("validates to a map for the sample manifest in both modes", async () => {
    for (const mode of ["local", "deployed"] as const) {
      const r = await read(fakeStore(shared), { mode });
      const v = validateSettings(manifest, r.raw, { from: "store" });
      expect(v.ok).toBe(true);
      expect(v.values).toMatchObject({
        ACME_PORT: 3000,
        ACME_ENABLE_WRITES: false,
        ACME_JQL: "project = SHARED",
      });
      expect(v.references).toEqual({ ACME_WEBHOOK_SECRET: REF });
    }
  });

  it("gives an etag that changes when a value changes", async () => {
    const a = await read(fakeStore(shared));
    const b = await read(
      fakeStore(shared.map((i) => (i.key === "acme/ACME_JQL" ? { ...i, etag: "changed" } : i))),
    );
    expect(a.etag).toMatch(/^[0-9a-f]{64}$/);
    expect(b.etag).not.toBe(a.etag);
  });
});

describe("developer labels (local mode only)", () => {
  const labelled = [
    ...shared,
    item("acme/ACME_JQL", "project = MINE", developerLabel(OID)),
    item("acme/ACME_LOG_LEVEL", "debug", developerLabel(OTHER)),
    item("acme/ACME_PORT", "  ", developerLabel(OID)),
  ];

  it("a developer's labelled value wins over the shared one, and is named in overridden", async () => {
    const r = await read(fakeStore(labelled), { developer: OID });
    expect(r.raw.ACME_JQL).toBe("project = MINE");
    expect(r.overridden).toEqual(["ACME_JQL"]);
  });

  it("never reads a second developer's label", async () => {
    const store = fakeStore(labelled);
    const r = await read(store, { developer: OID });
    expect(r.raw.ACME_LOG_LEVEL).toBe("info");
    expect(store.filters.map((f) => f.labelFilter)).toEqual(["\0", developerLabel(OID)]);
  });

  it("drops a labelled item the store returns for someone else", async () => {
    const leaky: AppConfigClientLike = {
      async *listSettings({ labelFilter }) {
        if (labelFilter === "\0") yield* shared.filter((i) => i.key.startsWith("acme/"));
        else yield item("acme/ACME_LOG_LEVEL", "debug", developerLabel(OTHER));
      },
    };
    const r = await readAppConfiguration({
      endpoint: ENDPOINT,
      service: "acme",
      mode: "local",
      developer: OID,
      manifest,
      client: leaky,
    });
    expect(r.raw.ACME_LOG_LEVEL).toBe("info");
    expect(r.overridden).toEqual([]);
  });

  it("a blank labelled value is no override: the shared value stands", async () => {
    const r = await read(fakeStore(labelled), { developer: OID });
    expect(r.raw.ACME_PORT).toBe("");
    expect(r.overridden).not.toContain("ACME_PORT");
  });

  it("with no developer, only shared values are read", async () => {
    const store = fakeStore(labelled);
    const r = await read(store);
    expect(r.raw.ACME_JQL).toBe("project = SHARED");
    expect(store.filters.map((f) => f.labelFilter)).toEqual(["\0"]);
  });

  it("a labelled value for a strict setting is ignored and reported", async () => {
    const r = await read(
      fakeStore([...labelled, item("acme/ACME_ENABLE_WRITES", "true", developerLabel(OID))]),
      {
        developer: OID,
      },
    );
    expect(r.raw.ACME_ENABLE_WRITES).toBe("false");
    expect(r.labelIgnored).toEqual(["ACME_ENABLE_WRITES"]);
    expect(r.overridden).not.toContain("ACME_ENABLE_WRITES");
  });

  it("a labelled value for a secret is ignored and reported, so a label cannot point at another vault", async () => {
    const elsewhere = "https://kv-someone-else.vault.azure.net/secrets/acme-webhook-secret";
    const r = await read(
      fakeStore([
        ...labelled,
        item(
          "acme/ACME_WEBHOOK_SECRET",
          JSON.stringify({ uri: elsewhere }),
          developerLabel(OID),
          KV_CT,
        ),
      ]),
      { developer: OID },
    );
    expect(r.raw.ACME_WEBHOOK_SECRET).toEqual({ keyVaultReference: REF });
    expect(r.labelIgnored).toEqual(["ACME_WEBHOOK_SECRET"]);
    expect(r.overridden).not.toContain("ACME_WEBHOOK_SECRET");
  });

  it("a blank labelled value for a strict or secret setting is reported like any other", async () => {
    const r = await read(
      fakeStore([
        ...labelled,
        item("acme/ACME_ENABLE_WRITES", "  ", developerLabel(OID)),
        item("acme/ACME_WEBHOOK_SECRET", "", developerLabel(OID)),
      ]),
      { developer: OID },
    );
    expect(r.labelIgnored.sort()).toEqual(["ACME_ENABLE_WRITES", "ACME_WEBHOOK_SECRET"]);
    expect(r.raw.ACME_ENABLE_WRITES).toBe("false");
  });
});

describe("names that are not setting names", () => {
  it.each(["__proto__", "constructor", "prototype", "hasOwnProperty", "acme_lower", "1BAD", "A-B"])(
    "drops %s and reports it, shared or labelled",
    async (bad) => {
      const r = await read(
        fakeStore([
          ...shared,
          item(`acme/${bad}`, '{"polluted":true}'),
          item(`acme/${bad}`, "x", developerLabel(OID)),
        ]),
        { developer: OID },
      );
      expect(r.invalidNames).toEqual([bad]);
      expect(Object.prototype.hasOwnProperty.call(r.raw, bad)).toBe(false);
      expect(Object.getPrototypeOf(r.raw)).toBeNull();
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    },
  );
});

describe("deployed mode reads no label", () => {
  it("sends only the unlabelled filter, even when labelled values exist", async () => {
    const store = fakeStore([
      ...shared,
      item("acme/ACME_JQL", "project = MINE", developerLabel(OID)),
    ]);
    const r = await read(store, { mode: "deployed" });
    expect(store.filters).toEqual([{ keyFilter: "acme/*", labelFilter: "\0" }]);
    expect(r.raw.ACME_JQL).toBe("project = SHARED");
    expect(r.overridden).toEqual([]);
  });

  it("refuses a developer when deployed", async () => {
    await expect(read(fakeStore(shared), { mode: "deployed", developer: OID })).rejects.toThrow(
      McpKitError,
    );
  });

  it("developerFromToken is refused when deployed", () => {
    expect(() => developerFromToken(fakeJwt({ oid: OID }), "deployed")).toThrow(McpKitError);
  });
});

describe("developerFromToken", () => {
  it("reads the oid claim, lower case", () => {
    expect(developerFromToken(fakeJwt({ oid: OID.toUpperCase() }), "local")).toBe(OID);
  });

  it.each([
    ["no oid", fakeJwt({ sub: "x" })],
    ["an oid that is not a GUID", fakeJwt({ oid: "dev:*" })],
    ["not a JWT", "abc"],
    ["a payload that is not JSON", "a.b.c"],
  ])("gives no developer for %s", (_label, token) => {
    expect(developerFromToken(token, "local")).toBeUndefined();
  });
});

describe("failures are typed, and never carry a token", () => {
  const TOKEN = fakeJwt({ oid: OID, secret: "tok-SECRET-value" });
  const failing = (err: unknown): AppConfigClientLike => ({
    // eslint-disable-next-line require-yield
    async *listSettings() {
      throw err;
    },
  });
  const restError = (statusCode: number) =>
    Object.assign(new Error(`Status ${statusCode} for token ${TOKEN}`), {
      name: "RestError",
      statusCode,
    });

  it.each([
    ["unauthorized", restError(401)],
    ["unauthorized", restError(403)],
    ["not-found", restError(404)],
    [
      "unreachable",
      Object.assign(new Error(`connect ECONNREFUSED ${TOKEN}`), { code: "ECONNREFUSED" }),
    ],
    [
      "unauthorized",
      Object.assign(new Error(`bad credential ${TOKEN}`), { name: "CredentialUnavailableError" }),
    ],
  ])("maps to %s", async (reason, err) => {
    const p = readAppConfiguration({
      endpoint: ENDPOINT,
      service: "acme",
      mode: "local",
      manifest,
      client: failing(err),
    });
    await expect(p).rejects.toBeInstanceOf(ConfigReadError);
    const caught = (await p.catch((e: unknown) => e)) as ConfigReadError;
    expect(caught.reason).toBe(reason);
    expect(caught.source).toBe("app-configuration");
    // TOKEN is the whole token as it appears in the SDK's message; checking
    // only its decoded claim would pass whatever the error carried.
    const surfaced = `${caught.message} ${caught.detail ?? ""} ${caught.hint ?? ""}`;
    expect(surfaced).not.toContain(TOKEN);
    expect(surfaced).not.toContain(TOKEN.split(".")[1]!);
    expect(stderr.join("")).not.toContain(TOKEN.split(".")[1]!);
  });

  it("an empty store for the service is not-found", async () => {
    const p = read(fakeStore([item("other/ACME_JQL", "x")]));
    await expect(p).rejects.toMatchObject({ reason: "not-found" });
  });

  it("a store that does not answer within the deadline is timeout", async () => {
    const hanging: AppConfigClientLike = {
      // eslint-disable-next-line require-yield
      async *listSettings() {
        await new Promise(() => {});
      },
    };
    const p = readAppConfiguration({
      endpoint: ENDPOINT,
      service: "acme",
      mode: "local",
      manifest,
      client: hanging,
      timeoutMs: 30,
    });
    await expect(p).rejects.toMatchObject({ reason: "timeout" });
  });

  it("the deadline covers the whole read, both label filters together", async () => {
    // The shared read answers in time; the developer's label read does not.
    // One deadline covers both, so the whole read times out.
    let calls = 0;
    const slow: AppConfigClientLike = {
      async *listSettings({ labelFilter }) {
        calls++;
        await new Promise((r) => setTimeout(r, labelFilter === "\0" ? 5 : 200));
        if (labelFilter === "\0") yield item("acme/ACME_JQL", "x");
      },
    };
    const p = readAppConfiguration({
      endpoint: ENDPOINT,
      service: "acme",
      mode: "local",
      developer: OID,
      manifest,
      client: slow,
      timeoutMs: 40,
    });
    await expect(p).rejects.toMatchObject({ reason: "timeout" });
    expect(calls).toBe(2);
  });
});

describe("resolveReferences", () => {
  const secrets = (values: Record<string, string>, credential?: TokenCredentialLike) => {
    const seen: string[] = [];
    const clientFor = (vaultUrl: string): SecretClientLike => ({
      async getSecret(name) {
        if (credential) {
          const t = await credential.getToken(KEY_VAULT_SCOPE);
          if (t) seen.push(t.token);
        }
        const value = values[`${vaultUrl}/secrets/${name}`];
        if (value === undefined)
          throw Object.assign(new Error("nope"), { name: "RestError", statusCode: 404 });
        return { value };
      },
    });
    return { clientFor, seen };
  };

  it("resolves a reference, and the resolved value stays out of the cacheable record", async () => {
    const kv = secrets({ [REF]: "the-resolved-secret" });
    const r = await resolveReferences(
      { ACME_WEBHOOK_SECRET: REF },
      { credential: staticTokenCredential("kv", "key-vault", "local"), clientFor: kv.clientFor },
    );
    expect(r.resolved).toEqual({ ACME_WEBHOOK_SECRET: "the-resolved-secret" });
    const store = await read(fakeStore(shared));
    const v = validateSettings(manifest, store.raw, { from: "store" });
    const bytes = serialiseLastGood(manifest, {
      service: "acme",
      environment: "local",
      fetchedAt: "t",
      etag: store.etag,
      values: { ...v.values, ...r.resolved },
      references: v.references,
    });
    expect(bytes).not.toContain("the-resolved-secret");
    expect(bytes).toContain(REF);
  });

  it("reports a failed reference per setting and keeps the others", async () => {
    const other = "https://kv-example-local.vault.azure.net/secrets/other";
    const kv = secrets({ [REF]: "v" });
    const r = await resolveReferences(
      { A: REF, B: other },
      { credential: staticTokenCredential("kv", "key-vault", "local"), clientFor: kv.clientFor },
    );
    expect(r.resolved).toEqual({ A: "v" });
    expect(r.failed).toEqual([expect.objectContaining({ name: "B", reason: "not-found" })]);
  });

  it("with no Key Vault credential, resolution is only disabled", async () => {
    const r = await resolveReferences({ A: REF }, { credential: undefined });
    expect(r.resolved).toEqual({});
    expect(r.failed).toEqual([expect.objectContaining({ name: "A", reason: "not-configured" })]);
  });

  it("a secret that answers after the deadline is never added to the result", async () => {
    const r = await resolveReferences(
      { A: REF },
      {
        credential: staticTokenCredential("kv", "key-vault", "local"),
        clientFor: () => ({
          getSecret: () => new Promise((res) => setTimeout(() => res({ value: "too-late" }), 60)),
        }),
        timeoutMs: 20,
      },
    );
    await new Promise((res) => setTimeout(res, 90));
    expect(r.resolved).toEqual({});
    expect(r.failed).toEqual([expect.objectContaining({ name: "A", reason: "timeout" })]);
  });

  it("a vault that does not answer is a timeout for that setting", async () => {
    const r = await resolveReferences(
      { A: REF },
      {
        credential: staticTokenCredential("kv", "key-vault", "local"),
        clientFor: () => ({ getSecret: () => new Promise(() => {}) }),
        timeoutMs: 30,
      },
    );
    expect(r.failed).toEqual([expect.objectContaining({ name: "A", reason: "timeout" })]);
  });

  it("never names the secret value in a failure", async () => {
    const r = await resolveReferences(
      { A: REF },
      {
        credential: staticTokenCredential("kv", "key-vault", "local"),
        clientFor: () => ({
          getSecret: async () => {
            throw Object.assign(new Error("value=hunter2"), { name: "RestError", statusCode: 403 });
          },
        }),
      },
    );
    expect(r.failed[0]!.reason).toBe("unauthorized");
    expect(JSON.stringify(r)).not.toContain("hunter2");
  });
});

describe("credentials, one per audience", () => {
  const APP_TOKEN = fakeJwt({ oid: OID, aud: "https://azconfig.io" });
  const KV_TOKEN = fakeJwt({ oid: OID, aud: "https://vault.azure.net" });
  const boot = readBootstrapEnv(
    {
      AZURE_APPCONFIG_ENDPOINT: ENDPOINT,
      AZURE_APPCONFIG_ACCESS_TOKEN: APP_TOKEN,
      AZURE_KEYVAULT_ACCESS_TOKEN: KV_TOKEN,
    },
    "acme",
  );

  it("local: the App Configuration token reaches only the store, and the Key Vault token only the vault", async () => {
    const creds = configCredentials(boot, "local");
    const store = fakeStore(shared, creds.appConfiguration);
    await read(store);
    const kv = { seen: [] as string[] };
    await resolveReferences(
      { A: REF },
      {
        credential: creds.keyVault,
        clientFor: () => ({
          async getSecret() {
            kv.seen.push((await creds.keyVault!.getToken(KEY_VAULT_SCOPE))!.token);
            return { value: "x" };
          },
        }),
      },
    );
    expect(store.tokensSeen).toEqual([APP_TOKEN]);
    expect(kv.seen).toEqual([KV_TOKEN]);
  });

  it("each static credential refuses the other audience's scope", async () => {
    const creds = configCredentials(boot, "local");
    await expect(creds.appConfiguration!.getToken(KEY_VAULT_SCOPE)).rejects.toThrow();
    await expect(creds.keyVault!.getToken(APP_CONFIGURATION_SCOPE)).rejects.toThrow();
    await expect(
      creds.appConfiguration!.getToken("https://graph.microsoft.com/.default"),
    ).rejects.toThrow();
  });

  it("a refusal never carries the token", async () => {
    const creds = configCredentials(boot, "local");
    const err = (await creds
      .appConfiguration!.getToken(KEY_VAULT_SCOPE)
      .catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain(APP_TOKEN);
  });

  it("local with no tokens: no credential, so no store read and no resolution", () => {
    const creds = configCredentials(readBootstrapEnv({}, "acme"), "local");
    expect(creds).toEqual({ appConfiguration: undefined, keyVault: undefined });
  });

  it("deployed: a static token is refused, from the bootstrap and directly", () => {
    expect(() => configCredentials(boot, "deployed")).toThrow(McpKitError);
    expect(() => staticTokenCredential("x", "app-configuration", "deployed")).toThrow(McpKitError);
    const halfBoot = readBootstrapEnv({ AZURE_KEYVAULT_ACCESS_TOKEN: KV_TOKEN }, "acme");
    expect(() => configCredentials(halfBoot, "deployed")).toThrow(McpKitError);
  });

  it("deployed: one workload or managed identity credential for both audiences", () => {
    const creds = configCredentials(
      readBootstrapEnv({ AZURE_APPCONFIG_ENDPOINT: ENDPOINT }, "acme"),
      "deployed",
      {
        env: {
          AZURE_FEDERATED_TOKEN_FILE: "/t",
          AZURE_CLIENT_ID: "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0",
          AZURE_TENANT_ID: "72f988bf-86f1-41af-91ab-2d7cd011db47",
        },
      },
    );
    expect(creds.appConfiguration).toBeDefined();
    expect(creds.keyVault).toBe(creds.appConfiguration);
  });
});

describe("no Azure SDK", () => {
  it("the kit depends on no @azure package, and the built config entry imports none", () => {
    const root = join(import.meta.dirname, "..");
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<
      string,
      Record<string, string> | undefined
    >;
    for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      expect(Object.keys(pkg[field] ?? {}).filter((n) => n.startsWith("@azure/"))).toEqual([]);
    }
    const entry = readFileSync(join(root, "dist", "config", "index.js"), "utf8");
    expect(entry).not.toMatch(/["']@azure\//);
  });
});
