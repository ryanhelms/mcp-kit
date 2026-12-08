import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONFIG_REDIS_CONNECT_TIMEOUT_MS,
  ConfigUnavailableError,
  configHealthFields,
  connectConfigRedis,
  defineSettings,
  holdBackStrict,
  loadServiceConfig,
  ConfigInvalidError,
  readLastGood,
  redisKey,
  serialiseLastGood,
  type AppConfigClientLike,
  type AppConfigItem,
  type ConfigCredentials,
  type LoadServiceConfigOptions,
  type RedisConstructorLike,
  type RedisLike,
  type SecretClientLike,
} from "../src/config/index.js";
import { McpKitError } from "../src/util/errors.js";

/*
 * The chain. Every Azure and Redis call here is a fake: no
 * test touches a real store, vault or Redis.
 */

const SERVICE = "acme-mcp";
const ENDPOINT = "https://appcs-test.azconfig.io";
const OID = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-2222-4333-8444-555555555555";
const SECRET_URI = "https://kv-test.vault.azure.net/secrets/acme-webhook";
const SECRET_VALUE = "resolved-SECRET-do-not-cache";

const manifest = defineSettings([
  {
    name: "ACME_LOG_LEVEL",
    type: "enum",
    values: ["error", "warn", "info", "debug"],
    default: "info",
    required: false,
    secret: false,
  },
  { name: "ACME_JQL", type: "string", required: true, secret: false },
  {
    name: "ACME_ENABLE_WRITES",
    type: "bool",
    default: false,
    required: false,
    secret: false,
    strict: true,
  },
  {
    name: "ACME_HTTP_AUTH",
    type: "enum",
    values: ["local", "bearer"],
    default: "bearer",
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

type Values = Record<string, string | { ref: string }>;

/** A fake store: shared values and, optionally, one developer's labelled values. */
function fakeStore(
  shared: Values,
  labelled: Record<string, Values> = {},
  down: boolean | Error = false,
) {
  const calls: string[] = [];
  const toItem = (name: string, v: string | { ref: string }, label?: string): AppConfigItem => ({
    key: `${SERVICE}/${name}`,
    ...(label ? { label } : {}),
    ...(typeof v === "string"
      ? { value: v }
      : {
          value: JSON.stringify({ uri: v.ref }),
          contentType: "application/vnd.microsoft.appconfig.keyvaultref+json;charset=utf-8",
        }),
    etag: `e-${name}`,
  });
  const client: AppConfigClientLike = {
    async *listSettings({ labelFilter }) {
      calls.push(labelFilter);
      if (down instanceof Error) throw down;
      if (down) throw Object.assign(new Error("down"), { statusCode: 503 });
      const items =
        labelFilter === "\0"
          ? Object.entries(shared).map(([n, v]) => toItem(n, v))
          : Object.entries(labelled[labelFilter] ?? {}).map(([n, v]) => toItem(n, v, labelFilter));
      for (const i of items) yield i;
    },
  };
  return { client, calls };
}

/** A fake Redis over a Map, recording the commands sent. */
function fakeRedis(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const commands: string[] = [];
  const client: RedisLike & { data: Map<string, string>; commands: string[] } = {
    data,
    commands,
    async get(key) {
      commands.push(`GET ${key}`);
      return data.get(key) ?? null;
    },
    async set(key, value) {
      commands.push(`SET ${key}`);
      data.set(key, value);
      return "OK";
    },
  };
  return client;
}

const failingRedis = (err: Error): RedisLike => ({
  get: () => Promise.reject(err),
  set: () => Promise.reject(err),
});

const secrets = (values: Record<string, string>) => {
  const asked: string[] = [];
  const clientFor = (vaultUrl: string): SecretClientLike => ({
    async getSecret(name) {
      asked.push(`${vaultUrl}/secrets/${name}`);
      const v = values[`${vaultUrl}/secrets/${name}`];
      if (v === undefined) throw Object.assign(new Error("nf"), { statusCode: 404 });
      return { value: v };
    },
  });
  return { clientFor, asked };
};

const cred = { getToken: async () => ({ token: "t", expiresOnTimestamp: Date.now() + 60_000 }) };
const CREDS: ConfigCredentials = { appConfiguration: cred, keyVault: cred };

const LOCAL = { AZURE_APPCONFIG_ENDPOINT: ENDPOINT, CONFIG_REDIS_URL: "redis://cfg:6379" };
const NOW = Date.parse("2026-11-19T12:00:00.000Z");

/** A copy as the store would have written it. */
function copy(
  values: Record<string, string>,
  extra: { developer?: string; fetchedAt?: string } = {},
) {
  return serialiseLastGood(manifest, {
    service: SERVICE,
    environment: "local",
    ...(extra.developer ? { developer: extra.developer } : {}),
    fetchedAt: extra.fetchedAt ?? "2026-11-19T11:00:00.000Z",
    etag: "e",
    values,
    references: {},
  });
}

let stderr: string[];
beforeEach(() => {
  stderr = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  });
});
afterEach(() => vi.restoreAllMocks());

const logLines = () => stderr.map((l) => JSON.parse(l) as Record<string, unknown>);

function load(opts: Partial<LoadServiceConfigOptions> & { env: NodeJS.ProcessEnv }) {
  return loadServiceConfig({
    service: SERVICE,
    manifest,
    credentials: CREDS,
    now: () => NOW,
    ...opts,
  });
}

describe("loadServiceConfig: the chain", () => {
  it("store up: store values, last-good written, source app-configuration", async () => {
    const store = fakeStore({ ACME_LOG_LEVEL: "debug", ACME_JQL: "project = A" });
    const redis = fakeRedis();
    const r = await load({ env: { ...LOCAL }, appConfigClient: store.client, redis });
    expect(r.source).toBe("app-configuration");
    expect(r.values.ACME_LOG_LEVEL).toBe("debug");
    expect(r.values.ACME_JQL).toBe("project = A");
    expect(r.ageMs).toBe(0);
    expect(r.heldBack).toEqual([]);
    expect(redis.commands).toEqual([`SET ${redisKey("local", SERVICE)}`]);
    const saved = JSON.parse(redis.data.get(redisKey("local", SERVICE))!);
    expect(saved.values).toEqual({
      ACME_LOG_LEVEL: "debug",
      ACME_JQL: "project = A",
      ACME_ENABLE_WRITES: "false",
      ACME_HTTP_AUTH: "bearer",
    });
    const lines = logLines().filter((l) => l.event === "config");
    expect(lines.at(-1)).toMatchObject({
      service: SERVICE,
      mode: "local",
      source: "app-configuration",
    });
  });

  it("a failed save is logged, not fatal", async () => {
    const store = fakeStore({ ACME_JQL: "x" });
    const r = await load({
      env: { ...LOCAL },
      appConfigClient: store.client,
      redis: failingRedis(
        Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      ),
    });
    expect(r.source).toBe("app-configuration");
    expect(
      logLines().some((l) => /last-good copy not saved: unreachable/.test(String(l.message))),
    ).toBe(true);
  });

  it("store down with a copy: redis, with its age", async () => {
    const redis = fakeRedis({ [redisKey("local", SERVICE)]: copy({ ACME_JQL: "from copy" }) });
    const r = await load({
      env: { ...LOCAL },
      appConfigClient: fakeStore({}, {}, true).client,
      redis,
    });
    expect(r.source).toBe("redis");
    expect(r.values.ACME_JQL).toBe("from copy");
    expect(r.ageMs).toBe(60 * 60 * 1000);
    expect(r.fetchedAt).toBe("2026-11-19T11:00:00.000Z");
    const failedLine = logLines().find((l) => l.source === "app-configuration" && l.reason);
    expect(failedLine).toMatchObject({ event: "config", reason: "unreachable", mode: "local" });
  });

  it("both down: env", async () => {
    const r = await load({
      env: { ...LOCAL, ACME_JQL: "from env" },
      appConfigClient: fakeStore({}, {}, true).client,
      redis: fakeRedis(),
    });
    expect(r.source).toBe("env");
    expect(r.values.ACME_JQL).toBe("from env");
  });

  it("nothing satisfies a required setting: refuses, listing three reasons", async () => {
    const err = await load({
      env: { ...LOCAL },
      appConfigClient: fakeStore({}, {}, true).client,
      redis: fakeRedis(),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigUnavailableError);
    const attempts = (err as ConfigUnavailableError).attempts;
    expect(attempts.map((a) => [a.source, a.reason])).toEqual([
      ["app-configuration", "unreachable"],
      ["redis", "not-found"],
      ["env", "invalid"],
    ]);
    expect((err as Error).message).toMatch(/ACME_JQL/);
  });

  it("a copy that fails the current manifest is rejected and the chain moves on", async () => {
    const redis = fakeRedis({
      [redisKey("local", SERVICE)]: copy({ ACME_JQL: "x", ACME_LOG_LEVEL: "verbose" }),
    });
    const r = await load({
      env: { ...LOCAL, ACME_JQL: "env" },
      appConfigClient: fakeStore({}, {}, true).client,
      redis,
    });
    expect(r.source).toBe("env");
    expect(logLines().find((l) => l.source === "redis" && l.reason)).toMatchObject({
      reason: "invalid",
      detail: "ACME_LOG_LEVEL (redis)",
    });
  });

  it("a copy recorded for another service under this key is rejected", async () => {
    const foreign = copy({ ACME_JQL: "x" }).replace(
      `"service":"${SERVICE}"`,
      '"service":"other-mcp"',
    );
    const r = await load({
      env: { ...LOCAL, ACME_JQL: "env" },
      appConfigClient: fakeStore({}, {}, true).client,
      redis: fakeRedis({ [redisKey("local", SERVICE)]: foreign }),
    });
    expect(r.source).toBe("env");
    expect(logLines().find((l) => l.source === "redis" && l.reason)?.reason).toBe("rejected");
  });

  describe("developer of the copy (local)", () => {
    const token = (oid: string) => fakeJwt({ oid });
    const run = (env: NodeJS.ProcessEnv, copyDeveloper?: string) =>
      load({
        env: { ...LOCAL, ACME_JQL: "env", ...env },
        appConfigClient: fakeStore({}, {}, true).client,
        redis: fakeRedis({
          [redisKey("local", SERVICE)]: copy(
            { ACME_JQL: "copy" },
            copyDeveloper ? { developer: copyDeveloper } : {},
          ),
        }),
      });

    it("another developer's copy is rejected", async () => {
      const r = await run({ AZURE_APPCONFIG_ACCESS_TOKEN: token(OID) }, OTHER);
      expect(r.source).toBe("env");
      expect(logLines().find((l) => l.source === "redis" && l.reason)?.reason).toBe("rejected");
    });

    it("no current developer and a copy with one: rejected", async () => {
      const r = await run({}, OID);
      expect(r.source).toBe("env");
      expect(logLines().find((l) => l.source === "redis" && l.reason)?.reason).toBe("rejected");
    });

    it("no current developer and a copy without one: accepted", async () => {
      expect((await run({})).source).toBe("redis");
    });

    it("the developer's own copy: accepted, and reported", async () => {
      const r = await run({ AZURE_APPCONFIG_ACCESS_TOKEN: token(OID) }, OID);
      expect(r.source).toBe("redis");
      expect(r.developer).toBe(OID);
    });
  });

  it("labelled values are read for the developer and reported as overridden", async () => {
    const store = fakeStore(
      { ACME_JQL: "shared", ACME_LOG_LEVEL: "info" },
      { [`dev:${OID}`]: { ACME_LOG_LEVEL: "debug", ACME_ENABLE_WRITES: "true" } },
    );
    const redis = fakeRedis();
    const r = await load({
      env: { ...LOCAL, AZURE_APPCONFIG_ACCESS_TOKEN: fakeJwt({ oid: OID }) },
      appConfigClient: store.client,
      redis,
    });
    expect(r.values.ACME_LOG_LEVEL).toBe("debug");
    expect(r.values.ACME_ENABLE_WRITES).toBe(false); // a label never moves a strict setting
    expect(r.overridden).toEqual(["ACME_LOG_LEVEL"]);
    expect(r.developer).toBe(OID);
    expect(JSON.parse(redis.data.get(redisKey("local", SERVICE))!).developer).toBe(OID);
  });

  describe("secrets and env-only settings", () => {
    it("writes no resolved secret and no env-only value to Redis; env-only is merged in", async () => {
      const store = fakeStore({
        ACME_JQL: "x",
        ACME_WEBHOOK_SECRET: { ref: SECRET_URI },
        ACME_PLUGIN_TOKEN: "store-must-not-win",
      });
      const kv = secrets({ [SECRET_URI]: SECRET_VALUE });
      const redis = fakeRedis();
      const r = await load({
        env: { ...LOCAL, ACME_PLUGIN_TOKEN: "env-plugin-VALUE" },
        appConfigClient: store.client,
        secretClientFor: kv.clientFor,
        redis,
      });
      expect(r.source).toBe("app-configuration");
      expect(r.values.ACME_WEBHOOK_SECRET).toBe(SECRET_VALUE);
      expect(r.values.ACME_PLUGIN_TOKEN).toBe("env-plugin-VALUE");
      const bytes = redis.data.get(redisKey("local", SERVICE))!;
      expect(bytes).not.toContain(SECRET_VALUE);
      expect(bytes).not.toContain("env-plugin-VALUE");
      expect(bytes).not.toContain("store-must-not-win");
      expect(JSON.parse(bytes).values.ACME_WEBHOOK_SECRET).toEqual({
        keyVaultReference: SECRET_URI,
      });
      expect(stderr.join("")).not.toContain(SECRET_VALUE);
    });

    it("a copy's references are resolved again", async () => {
      const bytes = serialiseLastGood(manifest, {
        service: SERVICE,
        environment: "local",
        fetchedAt: "2026-11-19T11:00:00.000Z",
        etag: "e",
        values: { ACME_JQL: "x" },
        references: { ACME_WEBHOOK_SECRET: SECRET_URI },
      });
      const kv = secrets({ [SECRET_URI]: SECRET_VALUE });
      const r = await load({
        env: { ...LOCAL },
        appConfigClient: fakeStore({}, {}, true).client,
        secretClientFor: kv.clientFor,
        redis: fakeRedis({ [redisKey("local", SERVICE)]: bytes }),
      });
      expect(r.source).toBe("redis");
      expect(r.values.ACME_WEBHOOK_SECRET).toBe(SECRET_VALUE);
      expect(kv.asked).toEqual([SECRET_URI]);
    });

    it("an unresolvable reference takes the setting's env value", async () => {
      const store = fakeStore({ ACME_JQL: "x", ACME_WEBHOOK_SECRET: { ref: SECRET_URI } });
      const r = await load({
        env: { ...LOCAL, ACME_WEBHOOK_SECRET: "env-secret" },
        appConfigClient: store.client,
        secretClientFor: secrets({}).clientFor,
        redis: fakeRedis(),
      });
      expect(r.source).toBe("app-configuration");
      expect(r.values.ACME_WEBHOOK_SECRET).toBe("env-secret");
    });

    it("an unresolvable required reference with no env value fails that source", async () => {
      const strictManifest = defineSettings(
        manifest.settings.map((s) =>
          s.name === "ACME_WEBHOOK_SECRET" ? { ...s, required: true } : s,
        ),
      );
      const store = fakeStore({ ACME_JQL: "x", ACME_WEBHOOK_SECRET: { ref: SECRET_URI } });
      const err = await loadServiceConfig({
        service: SERVICE,
        manifest: strictManifest,
        credentials: CREDS,
        env: { ...LOCAL },
        appConfigClient: store.client,
        secretClientFor: secrets({}).clientFor,
        redis: fakeRedis(),
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConfigUnavailableError);
      expect((err as ConfigUnavailableError).attempts[0]).toMatchObject({
        source: "app-configuration",
        reason: "not-found",
      });
    });
  });

  describe("strict settings", () => {
    it("endpoint set, store down: env may not loosen a strict setting", async () => {
      const r = await load({
        env: { ...LOCAL, ACME_JQL: "x", ACME_ENABLE_WRITES: "true", ACME_HTTP_AUTH: "local" },
        appConfigClient: fakeStore({}, {}, true).client,
        redis: fakeRedis(),
      });
      expect(r.source).toBe("env");
      expect(r.values.ACME_ENABLE_WRITES).toBe(false);
      expect(r.values.ACME_HTTP_AUTH).toBe("bearer");
      expect(r.heldBack).toEqual(["ACME_ENABLE_WRITES", "ACME_HTTP_AUTH"]);
      expect(configHealthFields(r).config_held_back).toEqual([
        "ACME_ENABLE_WRITES",
        "ACME_HTTP_AUTH",
      ]);
      expect(logLines().filter((l) => l.level === "error" && l.setting)).toHaveLength(2);
    });

    it("endpoint set, store down: a Redis copy may not loosen one either", async () => {
      const redis = fakeRedis({
        [redisKey("local", SERVICE)]: copy({ ACME_JQL: "x", ACME_ENABLE_WRITES: "true" }),
      });
      const r = await load({
        env: { ...LOCAL },
        appConfigClient: fakeStore({}, {}, true).client,
        redis,
      });
      expect(r.source).toBe("redis");
      expect(r.values.ACME_ENABLE_WRITES).toBe(false);
      expect(r.heldBack).toEqual(["ACME_ENABLE_WRITES"]);
    });

    it("from the store: honoured, nothing held back", async () => {
      const r = await load({
        env: { ...LOCAL },
        appConfigClient: fakeStore({ ACME_JQL: "x", ACME_ENABLE_WRITES: "true" }).client,
        redis: fakeRedis(),
      });
      expect(r.values.ACME_ENABLE_WRITES).toBe(true);
      expect(r.heldBack).toEqual([]);
    });

    it("an invalid strict value in the fallback refuses; it is not replaced by the default", async () => {
      const err = await load({
        env: { ...LOCAL, ACME_JQL: "x", ACME_ENABLE_WRITES: "TRUE" },
        appConfigClient: fakeStore({}, {}, true).client,
        redis: fakeRedis(),
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConfigUnavailableError);
      expect((err as ConfigUnavailableError).attempts.at(-1)).toEqual({
        source: "env",
        reason: "invalid",
        detail: "ACME_ENABLE_WRITES (env)",
      });
    });

    it("no endpoint, local (the plugin's shape): writes on, nothing held back", async () => {
      const r = await load({ env: { ACME_JQL: "x", ACME_ENABLE_WRITES: "true" } });
      expect(r.source).toBe("env");
      expect(r.values.ACME_ENABLE_WRITES).toBe(true);
      expect(r.heldBack).toEqual([]);
    });

    it("no endpoint, Kubernetes (a chart that enables writes): writes on, nothing held back", async () => {
      const r = await load({
        env: { KUBERNETES_SERVICE_HOST: "10.0.0.1", ACME_JQL: "x", ACME_ENABLE_WRITES: "true" },
      });
      expect(r.values.ACME_ENABLE_WRITES).toBe(true);
      expect(r.heldBack).toEqual([]);
      expect(r.adopted).toBe(false);
    });

    it("holdBackStrict holds nothing without a store or from the store", () => {
      const values = { ACME_ENABLE_WRITES: true };
      expect(
        holdBackStrict(manifest, { ...values }, { storeConfigured: false, source: "env" }),
      ).toEqual([]);
      expect(
        holdBackStrict(
          manifest,
          { ...values },
          { storeConfigured: true, source: "app-configuration" },
        ),
      ).toEqual([]);
      expect(
        holdBackStrict(manifest, { ...values }, { storeConfigured: true, source: "env" }),
      ).toEqual(["ACME_ENABLE_WRITES"]);
    });
  });

  describe("same call, every environment", () => {
    it("(a) no Kubernetes and no setting at all: local, from env", async () => {
      const r = await loadServiceConfig({ service: SERVICE, manifest, env: { ACME_JQL: "x" } });
      expect(r).toMatchObject({
        mode: "local",
        source: "env",
        adopted: true,
        storeConfigured: false,
      });
      expect(r.environment).toBe("local");
    });

    it("(b) Kubernetes, endpoint, ENVIRONMENT=dev: deployed, no label read", async () => {
      const store = fakeStore({ ACME_JQL: "x" }, { [`dev:${OID}`]: { ACME_LOG_LEVEL: "debug" } });
      const redis = fakeRedis();
      const env = {
        KUBERNETES_SERVICE_HOST: "10.0.0.1",
        ENVIRONMENT: "dev",
        AZURE_APPCONFIG_ENDPOINT: ENDPOINT,
        CONFIG_REDIS_URL: "redis://cfg:6379",
        AZURE_FEDERATED_TOKEN_FILE: "/var/run/secrets/token",
        AZURE_CLIENT_ID: "00000000-0000-4000-8000-000000000001",
        AZURE_TENANT_ID: "00000000-0000-4000-8000-000000000002",
      };
      const r = await loadServiceConfig({
        service: SERVICE,
        manifest,
        env,
        appConfigClient: store.client,
        redis,
      });
      expect(r).toMatchObject({
        mode: "deployed",
        environment: "dev",
        source: "app-configuration",
      });
      expect(store.calls).toEqual(["\0"]);
      expect(r.values.ACME_LOG_LEVEL).toBe("info");
      expect(redis.commands).toEqual([`SET ${redisKey("dev", SERVICE)}`]);
      // A static token is refused when deployed.
      await expect(
        loadServiceConfig({
          service: SERVICE,
          manifest,
          env: { ...env, AZURE_APPCONFIG_ACCESS_TOKEN: fakeJwt({ oid: OID }) },
          appConfigClient: store.client,
          redis,
        }),
      ).rejects.toThrow(McpKitError);
    });

    it("(c) Kubernetes, endpoint, no ENVIRONMENT: refuses to start", async () => {
      await expect(
        loadServiceConfig({
          service: SERVICE,
          manifest,
          env: {
            KUBERNETES_SERVICE_HOST: "10.0.0.1",
            AZURE_APPCONFIG_ENDPOINT: ENDPOINT,
            ACME_JQL: "x",
          },
        }),
      ).rejects.toThrow(/ENVIRONMENT is not set/);
    });

    it("(d) Kubernetes with neither: env, not adopted, no store or Redis call", async () => {
      const store = fakeStore({ ACME_JQL: "store" });
      const redis = fakeRedis();
      const factory = vi.fn(async () => redis);
      const r = await loadServiceConfig({
        service: SERVICE,
        manifest,
        env: {
          KUBERNETES_SERVICE_HOST: "10.0.0.1",
          CONFIG_REDIS_URL: "redis://cfg:6379",
          ACME_JQL: "env",
        },
        appConfigClient: store.client,
        redis: factory,
      });
      expect(r).toMatchObject({ mode: "deployed", source: "env", adopted: false });
      expect(configHealthFields(r).config_adopted).toBe(false);
      expect(store.calls).toEqual([]);
      expect(factory).not.toHaveBeenCalled();
      expect(redis.commands).toEqual([]);
      expect(logLines().filter((l) => l.level === "warn" && l.adopted === false)).toHaveLength(1);
    });
  });

  describe("Redis", () => {
    const storeDown = () => fakeStore({}, {}, true).client;
    const redisAttempt = async (opts: Partial<LoadServiceConfigOptions>, env = LOCAL) => {
      const err = await load({ env: { ...env }, appConfigClient: storeDown(), ...opts }).catch(
        (e: unknown) => e,
      );
      return (err as ConfigUnavailableError).attempts.find((a) => a.source === "redis");
    };

    it("a URL but no client given: unavailable", async () => {
      expect(await redisAttempt({})).toMatchObject({ reason: "unavailable" });
    });

    it("no URL: not-configured, and the factory is never called", async () => {
      const factory = vi.fn(async () => fakeRedis());
      expect(
        await redisAttempt({ redis: factory }, {
          AZURE_APPCONFIG_ENDPOINT: ENDPOINT,
        } as typeof LOCAL),
      ).toMatchObject({ reason: "not-configured" });
      expect(factory).not.toHaveBeenCalled();
    });

    it("NOPERM is unauthorized, distinct from unreachable", async () => {
      const noperm = new Error(
        "NOPERM User acme-mcp has no permissions to access the 'config:x' key",
      );
      expect(await redisAttempt({ redis: failingRedis(noperm) })).toEqual({
        source: "redis",
        reason: "unauthorized",
        detail: "NOPERM",
      });
      const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      expect(await redisAttempt({ redis: failingRedis(refused) })).toMatchObject({
        reason: "unreachable",
      });
    });

    it("a factory that cannot load ioredis is unavailable", async () => {
      const missing = Object.assign(new Error("Cannot find package 'ioredis'"), {
        code: "ERR_MODULE_NOT_FOUND",
      });
      expect(await redisAttempt({ redis: () => Promise.reject(missing) })).toMatchObject({
        reason: "unavailable",
      });
    });

    it("a connection that never comes: timeout at 2 s, and the chain moves on", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const pending = redisAttempt({ redis: () => new Promise<RedisLike>(() => {}) });
        await vi.advanceTimersByTimeAsync(CONFIG_REDIS_CONNECT_TIMEOUT_MS + 10);
        expect(await pending).toMatchObject({ reason: "timeout" });
      } finally {
        vi.useRealTimers();
      }
      expect(CONFIG_REDIS_CONNECT_TIMEOUT_MS).toBe(2000);
    });

    it("closes a connection it opened, and never one it was given", async () => {
      const opened = { ...fakeRedis(), disconnect: vi.fn() };
      await load({
        env: { ...LOCAL, ACME_JQL: "x" },
        appConfigClient: storeDown(),
        redis: async () => opened,
      });
      expect(opened.disconnect).toHaveBeenCalledTimes(1);
      const given = { ...fakeRedis(), disconnect: vi.fn() };
      await load({ env: { ...LOCAL, ACME_JQL: "x" }, appConfigClient: storeDown(), redis: given });
      expect(given.disconnect).not.toHaveBeenCalled();
    });
  });
});

describe("readLastGood", () => {
  it("deployed: a copy carrying a developer is rejected even if a developer is passed", async () => {
    const bytes = serialiseLastGood(manifest, {
      service: SERVICE,
      environment: "dev",
      developer: OID,
      fetchedAt: "2026-11-19T11:00:00.000Z",
      etag: "e",
      values: { ACME_JQL: "x" },
      references: {},
    });
    const redis = fakeRedis({ [redisKey("dev", SERVICE)]: bytes });
    await expect(
      readLastGood(redis, {
        service: SERVICE,
        environment: "dev",
        mode: "deployed",
        developer: OID,
      }),
    ).rejects.toMatchObject({ reason: "rejected" });
  });
});

describe("connectConfigRedis", () => {
  it("creates the client with enableReadyCheck off, lazily, and connects", async () => {
    const seen: { url: string; options: Record<string, unknown> }[] = [];
    const Ctor = class {
      constructor(url: string, options: Record<string, unknown>) {
        seen.push({ url, options });
      }
      connect = async () => undefined;
      get = async () => null;
      set = async () => "OK";
    } as unknown as RedisConstructorLike;
    await connectConfigRedis(Ctor, "redis://u:p@h:6379");
    expect(seen[0]!.options).toMatchObject({
      enableReadyCheck: false,
      lazyConnect: true,
      connectTimeout: 2000,
      maxRetriesPerRequest: 0,
    });
  });

  it("no constructor: unavailable", async () => {
    await expect(connectConfigRedis(undefined, "redis://h")).rejects.toMatchObject({
      reason: "unavailable",
    });
  });

  it("a refused user: unauthorized, and the URL is not in the error", async () => {
    const Ctor = class {
      connect = () =>
        Promise.reject(new Error("WRONGPASS invalid username-password pair redis://u:pw@h"));
      disconnect = () => undefined;
      get = async () => null;
      set = async () => "OK";
    } as unknown as RedisConstructorLike;
    const err = await connectConfigRedis(Ctor, "redis://u:pw@h").catch((e: unknown) => e);
    expect(err).toMatchObject({ reason: "unauthorized", detail: "WRONGPASS" });
    expect(String((err as Error).message)).not.toContain("pw");
  });

  it("a connect that hangs: timeout", async () => {
    const Ctor = class {
      connect = () => new Promise(() => {});
      disconnect = vi.fn();
      get = async () => null;
      set = async () => "OK";
    } as unknown as RedisConstructorLike;
    await expect(connectConfigRedis(Ctor, "redis://h", { timeoutMs: 20 })).rejects.toMatchObject({
      reason: "timeout",
    });
  });
});

describe("health fields", () => {
  it("names the mode, source, age and what was overridden or held back; developer only locally", () => {
    const base = {
      values: {},
      source: "redis" as const,
      mode: "local" as const,
      adopted: true,
      storeConfigured: true,
      environment: "local" as const,
      developer: OID,
      overridden: ["ACME_LOG_LEVEL"],
      heldBack: ["ACME_ENABLE_WRITES"],
      fetchedAt: "2026-11-19T11:00:00.000Z",
      ageMs: 5,
      service: SERVICE,
    };
    expect(configHealthFields(base)).toEqual({
      config_mode: "local",
      config_adopted: true,
      config_source: "redis",
      config_age_ms: 5,
      config_service: SERVICE,
      config_developer: OID,
      config_overridden: ["ACME_LOG_LEVEL"],
      config_held_back: ["ACME_ENABLE_WRITES"],
    });
    expect(configHealthFields(base, NOW).config_age_ms).toBe(3_600_000);
    expect(configHealthFields({ ...base, mode: "deployed" })).not.toHaveProperty(
      "config_developer",
    );
  });
});

describe("review fixes", () => {
  it("a hand-written manifest gets defineSettings' checks: strict with no default refuses", async () => {
    const hand = {
      settings: manifest.settings.map((s) => {
        if (s.name !== "ACME_ENABLE_WRITES") return s;
        const { default: _ignored, ...rest } = s;
        return rest;
      }),
    };
    const redis = fakeRedis();
    await expect(
      loadServiceConfig({
        service: SERVICE,
        manifest: hand,
        credentials: CREDS,
        env: { ...LOCAL, ACME_JQL: "x", ACME_ENABLE_WRITES: "true" },
        appConfigClient: fakeStore({}, {}, true).client,
        redis,
      }),
    ).rejects.toThrow(/ACME_ENABLE_WRITES is strict and needs a default/);
    expect(redis.commands).toEqual([]);
  });

  describe("store unavailable: fall back, at error level, with the reason", () => {
    const cases: [string, Error | boolean | "empty" | "no-endpoint", string][] = [
      ["unreachable", Object.assign(new Error("x"), { statusCode: 503 }), "unreachable"],
      ["timeout", Object.assign(new Error("x"), { name: "AbortError" }), "timeout"],
      ["unauthorized", Object.assign(new Error("x"), { statusCode: 403 }), "unauthorized"],
      ["not-found", "empty", "not-found"],
      ["not-configured", "no-endpoint", "not-configured"],
    ];
    it.each(cases)("%s", async (_name, how, reason) => {
      const env =
        how === "no-endpoint"
          ? { CONFIG_REDIS_URL: "redis://cfg:6379", ACME_JQL: "env" }
          : { ...LOCAL, ACME_JQL: "env" };
      const store =
        how === "empty"
          ? fakeStore({})
          : fakeStore({ ACME_JQL: "store" }, {}, how === "no-endpoint" ? false : (how as Error));
      const r = await load({ env, appConfigClient: store.client, redis: fakeRedis() });
      expect(r.source).toBe("env");
      expect(r.fallbackReason).toBe(reason);
      expect(configHealthFields(r).config_fallback_reason).toBe(reason);
      const storeLine = logLines().find((l) => l.source === "app-configuration" && l.reason);
      if (reason === "not-configured")
        expect(storeLine).toBeUndefined(); // debug, below info
      else expect(storeLine).toMatchObject({ level: "error", reason });
    });

    it("no fallback reason when the store is the source", async () => {
      const r = await load({
        env: { ...LOCAL },
        appConfigClient: fakeStore({ ACME_JQL: "x" }).client,
        redis: fakeRedis(),
      });
      expect(r.fallbackReason).toBeUndefined();
      expect(configHealthFields(r)).not.toHaveProperty("config_fallback_reason");
    });
  });

  describe("store answered with a bad configuration: refuse, never fall back", () => {
    const copyThere = () => fakeRedis({ [redisKey("local", SERVICE)]: copy({ ACME_JQL: "copy" }) });

    it("a bad shared value refuses, naming the setting, the shape and the origin; Redis is never read", async () => {
      const redis = copyThere();
      const factory = vi.fn(async () => redis);
      const err = await load({
        env: { ...LOCAL, ACME_JQL: "env", AZURE_APPCONFIG_ACCESS_TOKEN: fakeJwt({ oid: OID }) },
        appConfigClient: fakeStore({ ACME_JQL: "x", ACME_ENABLE_WRITES: "TRUE" }).client,
        redis: factory,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConfigInvalidError);
      expect((err as Error).message).toContain("ACME_ENABLE_WRITES");
      expect((err as Error).message).toContain("an upper-case word");
      expect((err as Error).message).toContain("(from store shared)");
      expect((err as ConfigInvalidError).settings[0]).toMatchObject({ from: "store shared" });
      expect((err as Error).message).not.toContain("TRUE");
      expect(factory).not.toHaveBeenCalled();
      expect(redis.commands).toEqual([]);
    });

    it("a required setting absent from the store refuses", async () => {
      const redis = copyThere();
      const err = await load({
        env: { ...LOCAL, ACME_JQL: "env" },
        appConfigClient: fakeStore({ ACME_LOG_LEVEL: "info", ACME_JQL: "" }).client,
        redis,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConfigInvalidError);
      expect((err as ConfigInvalidError).settings.map((s) => s.name)).toEqual(["ACME_JQL"]);
      expect(redis.commands).toEqual([]);
    });

    it("an endpoint the loader will not send a token to refuses rather than falls back", async () => {
      const redis = copyThere();
      const err = await load({
        env: {
          ...LOCAL,
          AZURE_APPCONFIG_ENDPOINT: "https://appcs-test.example.com",
          ACME_JQL: "env",
        },
        appConfigClient: fakeStore({ ACME_JQL: "x" }).client,
        redis,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConfigInvalidError);
      expect(redis.commands).toEqual([]);
    });

    it("deployed: refuses too, with no origin", async () => {
      const err = await loadServiceConfig({
        service: SERVICE,
        manifest,
        credentials: CREDS,
        env: {
          KUBERNETES_SERVICE_HOST: "10.0.0.1",
          ENVIRONMENT: "dev",
          AZURE_APPCONFIG_ENDPOINT: ENDPOINT,
          ACME_JQL: "env",
        },
        appConfigClient: fakeStore({ ACME_JQL: "x", ACME_LOG_LEVEL: "verbose" }).client,
        redis: fakeRedis(),
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConfigInvalidError);
      expect((err as ConfigInvalidError).settings[0]).not.toHaveProperty("origin");
    });

    it("an invalid value under the caller's own label is reported and ignored; the shared value is used", async () => {
      const store = fakeStore(
        { ACME_JQL: "x", ACME_LOG_LEVEL: "warn" },
        { [`dev:${OID}`]: { ACME_LOG_LEVEL: "verbose", ACME_JQL: "mine" } },
      );
      const r = await load({
        env: { ...LOCAL, AZURE_APPCONFIG_ACCESS_TOKEN: fakeJwt({ oid: OID }) },
        appConfigClient: store.client,
        redis: fakeRedis(),
      });
      expect(r.source).toBe("app-configuration");
      expect(r.values.ACME_LOG_LEVEL).toBe("warn");
      expect(r.values.ACME_JQL).toBe("mine");
      expect(r.overridden).toEqual(["ACME_JQL"]);
      expect(
        logLines().find((l) => l.level === "error" && l.setting === "ACME_LOG_LEVEL"),
      ).toBeDefined();
    });

    it("an invalid label over a missing shared value leaves the default", async () => {
      const store = fakeStore({ ACME_JQL: "x" }, { [`dev:${OID}`]: { ACME_LOG_LEVEL: "verbose" } });
      const r = await load({
        env: { ...LOCAL, AZURE_APPCONFIG_ACCESS_TOKEN: fakeJwt({ oid: OID }) },
        appConfigClient: store.client,
        redis: fakeRedis(),
      });
      expect(r.values.ACME_LOG_LEVEL).toBe("info");
      expect(r.overridden).toEqual([]);
    });
  });

  it("a Redis factory that resolves after the deadline: the late client is closed, errors swallowed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const late = {
      ...fakeRedis(),
      disconnect: vi.fn(() => {
        throw new Error("already closed");
      }),
    };
    try {
      const pending = load({
        env: { ...LOCAL, ACME_JQL: "env" },
        appConfigClient: fakeStore({}, {}, true).client,
        redis: () =>
          new Promise<RedisLike>((resolve) =>
            setTimeout(() => resolve(late), CONFIG_REDIS_CONNECT_TIMEOUT_MS + 500),
          ),
      });
      await vi.advanceTimersByTimeAsync(CONFIG_REDIS_CONNECT_TIMEOUT_MS + 10);
      const r = await pending;
      expect(r.source).toBe("env");
      expect(late.disconnect).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(600);
      expect(late.disconnect).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a copy that pointed a secret at another vault is logged at error level before it is overwritten", async () => {
    const old = serialiseLastGood(manifest, {
      service: SERVICE,
      environment: "local",
      fetchedAt: "2026-11-19T11:00:00.000Z",
      etag: "e",
      values: { ACME_JQL: "x" },
      references: {
        ACME_WEBHOOK_SECRET: "https://kv-elsewhere.vault.azure.net/secrets/acme-webhook",
      },
    });
    const redis = fakeRedis({ [redisKey("local", SERVICE)]: old });
    const r = await load({
      env: { ...LOCAL },
      appConfigClient: fakeStore({ ACME_JQL: "x", ACME_WEBHOOK_SECRET: { ref: SECRET_URI } })
        .client,
      secretClientFor: secrets({ [SECRET_URI]: SECRET_VALUE }).clientFor,
      redis,
    });
    expect(r.source).toBe("app-configuration");
    const line = logLines().find((l) => l.level === "error" && l.setting === "ACME_WEBHOOK_SECRET");
    expect(line).toBeDefined();
    expect(JSON.stringify(line)).not.toContain("kv-elsewhere");
    expect(
      JSON.parse(redis.data.get(redisKey("local", SERVICE))!).values.ACME_WEBHOOK_SECRET,
    ).toEqual({
      keyVaultReference: SECRET_URI,
    });
  });

  it("the same vault: nothing logged", async () => {
    const same = serialiseLastGood(manifest, {
      service: SERVICE,
      environment: "local",
      fetchedAt: "2026-11-19T11:00:00.000Z",
      etag: "e",
      values: { ACME_JQL: "x" },
      references: { ACME_WEBHOOK_SECRET: SECRET_URI },
    });
    await load({
      env: { ...LOCAL },
      appConfigClient: fakeStore({ ACME_JQL: "x", ACME_WEBHOOK_SECRET: { ref: SECRET_URI } })
        .client,
      secretClientFor: secrets({ [SECRET_URI]: SECRET_VALUE }).clientFor,
      redis: fakeRedis({ [redisKey("local", SERVICE)]: same }),
    });
    expect(logLines().filter((l) => l.level === "error")).toEqual([]);
  });
});

describe("an invalid value names the source it came from", () => {
  const MALFORMED_ENV = { ...LOCAL, ACME_JQL: "x" };

  it("the store answered, Key Vault failed, the env stand-in is malformed: blamed on env, not the store", async () => {
    const intManifest = defineSettings(
      manifest.settings.map((s) =>
        s.name === "ACME_WEBHOOK_SECRET" ? { ...s, type: "url" as const } : s,
      ),
    );
    const redis = fakeRedis({ [redisKey("local", SERVICE)]: copy({ ACME_JQL: "copy" }) });
    const err = await loadServiceConfig({
      service: SERVICE,
      manifest: intManifest,
      credentials: CREDS,
      now: () => NOW,
      env: { ...MALFORMED_ENV, ACME_WEBHOOK_SECRET: "not a url" },
      appConfigClient: fakeStore({ ACME_JQL: "x", ACME_WEBHOOK_SECRET: { ref: SECRET_URI } })
        .client,
      secretClientFor: secrets({}).clientFor,
      redis,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigInvalidError);
    expect((err as ConfigInvalidError).settings).toEqual([
      expect.objectContaining({ name: "ACME_WEBHOOK_SECRET", from: "env" }),
    ]);
    expect((err as Error).message).toContain("(from env)");
    expect((err as Error).message).not.toContain("store");
    expect((err as Error).message).not.toContain("not a url");
    expect(redis.commands).toEqual([]);
  });

  it("a bad endpoint is the environment's", async () => {
    const err = await load({
      env: { ...MALFORMED_ENV, AZURE_APPCONFIG_ENDPOINT: "https://appcs-test.example.com" },
      appConfigClient: fakeStore({ ACME_JQL: "x" }).client,
      redis: fakeRedis(),
    }).catch((e: unknown) => e);
    expect((err as ConfigInvalidError).settings).toEqual([
      expect.objectContaining({ name: "AZURE_APPCONFIG_ENDPOINT", from: "env" }),
    ]);
  });

  it("an ignored developer label is logged as from store label", async () => {
    await load({
      env: { ...LOCAL, AZURE_APPCONFIG_ACCESS_TOKEN: fakeJwt({ oid: OID }) },
      appConfigClient: fakeStore(
        { ACME_JQL: "x" },
        { [`dev:${OID}`]: { ACME_LOG_LEVEL: "verbose" } },
      ).client,
      redis: fakeRedis(),
    });
    expect(
      logLines().find((l) => l.setting === "ACME_LOG_LEVEL" && l.level === "error"),
    ).toMatchObject({
      from: "store label",
    });
  });

  it("a malformed env-only setting is named as env in ConfigUnavailableError", async () => {
    const m = defineSettings([
      ...manifest.settings.filter((s) => s.name !== "ACME_PLUGIN_TOKEN"),
      { name: "ACME_PLUGIN_PORT", type: "int", required: false, secret: false, source: "env" },
    ]);
    const err = await loadServiceConfig({
      service: SERVICE,
      manifest: m,
      env: { ACME_JQL: "x", ACME_PLUGIN_PORT: "eighty" },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigUnavailableError);
    expect((err as ConfigUnavailableError).attempts).toEqual([
      { source: "env", reason: "invalid", detail: "ACME_PLUGIN_PORT (env)" },
    ]);
  });

  it("all sources failed: each attempt names where its bad values came from", async () => {
    const err = await load({
      env: { ...LOCAL, ACME_JQL: "x", ACME_LOG_LEVEL: "loud" },
      appConfigClient: fakeStore({}, {}, true).client,
      redis: fakeRedis({
        [redisKey("local", SERVICE)]: copy({ ACME_JQL: "x", ACME_LOG_LEVEL: "verbose" }),
      }),
    }).catch((e: unknown) => e);
    expect((err as ConfigUnavailableError).attempts.slice(1)).toEqual([
      { source: "redis", reason: "invalid", detail: "ACME_LOG_LEVEL (redis)" },
      { source: "env", reason: "invalid", detail: "ACME_LOG_LEVEL (env)" },
    ]);
  });

  it("from Redis, a bad env stand-in for a secret is named as env", async () => {
    const intManifest = defineSettings(
      manifest.settings.map((s) =>
        s.name === "ACME_WEBHOOK_SECRET" ? { ...s, type: "url" as const } : s,
      ),
    );
    const bytes = serialiseLastGood(intManifest, {
      service: SERVICE,
      environment: "local",
      fetchedAt: "2026-11-19T11:00:00.000Z",
      etag: "e",
      values: { ACME_JQL: "x" },
      references: { ACME_WEBHOOK_SECRET: SECRET_URI },
    });
    const err = await loadServiceConfig({
      service: SERVICE,
      manifest: intManifest,
      credentials: CREDS,
      env: { ...LOCAL, ACME_JQL: "x", ACME_WEBHOOK_SECRET: "not a url" },
      appConfigClient: fakeStore({}, {}, true).client,
      secretClientFor: secrets({}).clientFor,
      redis: fakeRedis({ [redisKey("local", SERVICE)]: bytes }),
    }).catch((e: unknown) => e);
    expect((err as ConfigUnavailableError).attempts[1]).toEqual({
      source: "redis",
      reason: "invalid",
      detail: "ACME_WEBHOOK_SECRET (env)",
    });
  });
});

describe("No store configured means no Redis, and nothing loosens a strict setting", () => {
  const LOOSE_COPY = () =>
    copy({ ACME_JQL: "copy", ACME_ENABLE_WRITES: "true", ACME_HTTP_AUTH: "local" });
  const STRICT_ENV = { ACME_JQL: "env", ACME_ENABLE_WRITES: "false", ACME_HTTP_AUTH: "bearer" };

  it("case 1, local with no endpoint: env wins; a copy is never read, the factory never called", async () => {
    const redis = fakeRedis({ [redisKey("local", SERVICE)]: LOOSE_COPY() });
    const factory = vi.fn(async () => redis);
    const r = await load({
      env: { CONFIG_REDIS_URL: "redis://cfg:6379", ...STRICT_ENV },
      redis: factory,
    });
    expect(r.source).toBe("env");
    expect(r.values.ACME_ENABLE_WRITES).toBe(false);
    expect(r.values.ACME_HTTP_AUTH).toBe("bearer");
    expect(r.heldBack).toEqual([]);
    expect(factory).not.toHaveBeenCalled();
    expect(redis.commands).toEqual([]);
    expect(r.redisReason).toBe("not-configured");
  });

  it("case 1b, a ready client passed with no endpoint: not touched either", async () => {
    const redis = fakeRedis({ [redisKey("local", SERVICE)]: LOOSE_COPY() });
    const r = await load({ env: { CONFIG_REDIS_URL: "redis://cfg:6379", ...STRICT_ENV }, redis });
    expect(r.source).toBe("env");
    expect(r.values.ACME_ENABLE_WRITES).toBe(false);
    expect(redis.commands).toEqual([]);
  });

  it("case 2, a cluster with no endpoint (not adopted): no Redis call, whatever is passed", async () => {
    const redis = fakeRedis({ [redisKey("dev", SERVICE)]: LOOSE_COPY() });
    const r = await loadServiceConfig({
      service: SERVICE,
      manifest,
      env: {
        KUBERNETES_SERVICE_HOST: "10.0.0.1",
        ENVIRONMENT: "dev",
        CONFIG_REDIS_URL: "redis://x",
        ...STRICT_ENV,
      },
      redis,
    });
    expect(r.values.ACME_ENABLE_WRITES).toBe(false);
    expect(redis.commands).toEqual([]);
  });

  it("case 3, a store configured and down: a loose copy is held back to the defaults", async () => {
    const redis = fakeRedis({ [redisKey("local", SERVICE)]: LOOSE_COPY() });
    const r = await load({
      env: { ...LOCAL },
      appConfigClient: fakeStore({}, {}, true).client,
      redis,
    });
    expect(r.source).toBe("redis");
    expect(r.values.ACME_ENABLE_WRITES).toBe(false);
    expect(r.values.ACME_HTTP_AUTH).toBe("bearer");
    expect(r.heldBack).toEqual(["ACME_ENABLE_WRITES", "ACME_HTTP_AUTH"]);
  });

  it("case 4, a copy without a developer read by a start that has one: accepted, strict still held back", async () => {
    const redis = fakeRedis({ [redisKey("local", SERVICE)]: LOOSE_COPY() });
    const r = await load({
      env: { ...LOCAL, AZURE_APPCONFIG_ACCESS_TOKEN: fakeJwt({ oid: OID }) },
      appConfigClient: fakeStore({}, {}, true).client,
      redis,
    });
    expect(r.source).toBe("redis");
    expect(r.values.ACME_ENABLE_WRITES).toBe(false);
    expect(r.heldBack).toEqual(["ACME_ENABLE_WRITES", "ACME_HTTP_AUTH"]);
  });

  it("case 5, a copy written under a manifest whose strict default differed: held back to today's default", async () => {
    // Today's default for ACME_HTTP_AUTH is bearer; the copy holds local.
    const redis = fakeRedis({
      [redisKey("local", SERVICE)]: copy({ ACME_JQL: "x", ACME_HTTP_AUTH: "local" }),
    });
    const r = await load({
      env: { ...LOCAL },
      appConfigClient: fakeStore({}, {}, true).client,
      redis,
    });
    expect(r.values.ACME_HTTP_AUTH).toBe("bearer");
    expect(r.heldBack).toEqual(["ACME_HTTP_AUTH"]);
  });

  it("case 6, a no-store start never writes a copy", async () => {
    const redis = fakeRedis();
    await load({ env: { CONFIG_REDIS_URL: "redis://cfg:6379", ...STRICT_ENV }, redis });
    expect(redis.commands.filter((c) => c.startsWith("SET"))).toEqual([]);
  });

  it("health shows why Redis was not used beside the store's reason", async () => {
    const r = await load({
      env: { ...LOCAL, ACME_JQL: "env" },
      appConfigClient: fakeStore({}, {}, true).client,
      redis: fakeRedis(),
    });
    expect(r.source).toBe("env");
    expect(configHealthFields(r)).toMatchObject({
      config_fallback_reason: "unreachable",
      config_redis_reason: "not-found",
    });
  });

  it("no Redis reason when Redis or the store was the source", async () => {
    const r = await load({
      env: { ...LOCAL },
      appConfigClient: fakeStore({}, {}, true).client,
      redis: fakeRedis({ [redisKey("local", SERVICE)]: copy({ ACME_JQL: "x" }) }),
    });
    expect(r.redisReason).toBeUndefined();
    expect(configHealthFields(r)).not.toHaveProperty("config_redis_reason");
  });

  it("ENVIRONMENT=dev in a laptop shell with no store: starts from env", async () => {
    const r = await loadServiceConfig({
      service: SERVICE,
      manifest,
      env: { ENVIRONMENT: "dev", ACME_JQL: "x" },
    });
    expect(r).toMatchObject({ mode: "local", environment: "local", source: "env" });
  });
});
