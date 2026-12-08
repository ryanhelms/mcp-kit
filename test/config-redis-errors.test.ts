import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ConfigUnavailableError,
  CONFIG_REDIS_CONNECT_TIMEOUT_MS,
  configHealthFields,
  connectConfigRedis,
  defineSettings,
  loadServiceConfig,
  redisKey,
  type AppConfigClientLike,
  type ConfigCredentials,
  type RedisConstructorLike,
  type RedisLike,
} from "../src/config/index.js";

/*
 * ioredis reports a refused password as an `error` event, then
 * rejects connect() with "Connection is closed.". With no `error` listener it
 * prints "[ioredis] Unhandled error event". The fake below behaves the same
 * way and records any error emitted with no listener. No real Redis is used.
 */

const PASSWORD = "s3cret-PASSWORD-value";
const URL_WITH_PASSWORD = `redis://acme-mcp:${PASSWORD}@redis.local:6379`;
const SERVICE = "acme-mcp";

type Behaviour =
  | "ok"
  | "wrongpass"
  | "invalid-pair"
  | "noauth"
  | "refused"
  | "dns"
  | "hang"
  | "wrongpass-then-hang"
  | "noperm-read"
  | "noperm-write"
  | "reset-on-read";

const closed = () => new Error("Connection is closed.");
const withUrl = (e: Error, code?: string) =>
  Object.assign(e, code ? { code } : {}, { message: `${e.message} (${URL_WITH_PASSWORD})` });

/** A stand-in for ioredis's Redis class with one behaviour. */
function fakeIORedis(behaviour: Behaviour) {
  const unhandled: unknown[] = [];
  const instances: FakeRedis[] = [];
  class FakeRedis extends EventEmitter {
    disconnected = false;
    constructor(
      readonly url: string,
      readonly options: Record<string, unknown>,
    ) {
      super();
      instances.push(this);
    }
    /** ioredis's silentEmit: an error with no listener is printed, not thrown. */
    raise(err: Error) {
      if (this.listenerCount("error") === 0) unhandled.push(err);
      else this.emit("error", err);
    }
    async connect() {
      switch (behaviour) {
        case "wrongpass":
          this.raise(
            withUrl(new Error("WRONGPASS invalid username-password pair or user is disabled.")),
          );
          throw closed();
        case "invalid-pair":
          this.raise(withUrl(new Error("ERR invalid username-password pair")));
          throw closed();
        case "noauth":
          this.raise(withUrl(new Error("NOAUTH Authentication required.")));
          throw closed();
        case "refused":
          this.raise(withUrl(new Error("connect ECONNREFUSED 10.0.0.9:6379"), "ECONNREFUSED"));
          throw closed();
        case "dns":
          this.raise(withUrl(new Error("getaddrinfo ENOTFOUND redis.local"), "ENOTFOUND"));
          throw closed();
        case "hang":
          return new Promise(() => {});
        case "wrongpass-then-hang":
          this.raise(withUrl(new Error("WRONGPASS invalid username-password pair")));
          return new Promise(() => {});
        default:
          return undefined;
      }
    }
    async get(): Promise<string | null> {
      if (behaviour === "noperm-read") {
        throw new Error("NOPERM User acme-mcp has no permissions to run the 'get' command");
      }
      if (behaviour === "reset-on-read") {
        this.raise(withUrl(new Error("read ECONNRESET"), "ECONNRESET"));
        throw closed();
      }
      return null;
    }
    async set(): Promise<unknown> {
      if (behaviour === "noperm-write") {
        throw new Error("NOPERM User acme-mcp has no permissions to access the 'config:x' key");
      }
      return "OK";
    }
    disconnect() {
      this.disconnected = true;
    }
  }
  return { Ctor: FakeRedis as unknown as RedisConstructorLike, unhandled, instances };
}

const manifest = defineSettings([
  { name: "ACME_JQL", type: "string", required: true, secret: false },
]);
const cred = { getToken: async () => ({ token: "t", expiresOnTimestamp: Date.now() + 60_000 }) };
const CREDS: ConfigCredentials = { appConfiguration: cred, keyVault: cred };
const ENV = {
  AZURE_APPCONFIG_ENDPOINT: "https://appcs-test.azconfig.io",
  CONFIG_REDIS_URL: URL_WITH_PASSWORD,
  ACME_JQL: "env",
};
const storeDown: AppConfigClientLike = {
  // eslint-disable-next-line require-yield
  async *listSettings() {
    throw Object.assign(new Error("down"), { statusCode: 503 });
  },
};
const storeUp: AppConfigClientLike = {
  async *listSettings({ labelFilter }) {
    if (labelFilter === "\0") yield { key: `${SERVICE}/ACME_JQL`, value: "store" };
  },
};

let stderr: string[];
beforeEach(() => {
  stderr = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  });
});
afterEach(() => vi.restoreAllMocks());

const noSecretIn = (...things: unknown[]) => {
  const text = things
    .map((t) => (t instanceof Error ? `${t.message} ${JSON.stringify(t)}` : JSON.stringify(t)))
    .join(" ");
  expect(text).not.toContain(PASSWORD);
  expect(text).not.toContain("acme-mcp:");
};

describe("connectConfigRedis classifies from the error event", () => {
  it.each([
    ["wrongpass", "unauthorized", "WRONGPASS"],
    ["invalid-pair", "unauthorized", "WRONGPASS"],
    ["noauth", "unauthorized", "NOAUTH"],
    ["refused", "unreachable", "ECONNREFUSED"],
    ["dns", "unreachable", "ENOTFOUND"],
  ] as const)("%s → %s (%s), with no unhandled error event", async (behaviour, reason, detail) => {
    const fake = fakeIORedis(behaviour);
    const err = await connectConfigRedis(fake.Ctor, URL_WITH_PASSWORD).catch((e: unknown) => e);
    expect(err).toMatchObject({ reason, detail });
    expect(fake.unhandled).toEqual([]);
    expect(fake.instances[0]!.disconnected).toBe(true);
    noSecretIn(err, stderr);
  });

  it("a connect that never answers → timeout", async () => {
    const fake = fakeIORedis("hang");
    await expect(
      connectConfigRedis(fake.Ctor, URL_WITH_PASSWORD, { timeoutMs: 20 }),
    ).rejects.toMatchObject({ reason: "timeout" });
  });

  it("a refused password explains a timeout that follows it", async () => {
    const fake = fakeIORedis("wrongpass-then-hang");
    await expect(
      connectConfigRedis(fake.Ctor, URL_WITH_PASSWORD, { timeoutMs: 20 }),
    ).rejects.toMatchObject({ reason: "unauthorized", detail: "WRONGPASS" });
    expect(fake.unhandled).toEqual([]);
  });

  it("the listener is on before connect() runs", async () => {
    const fake = fakeIORedis("ok");
    const client = await connectConfigRedis(fake.Ctor, URL_WITH_PASSWORD);
    expect((client as unknown as EventEmitter).listenerCount("error")).toBe(1);
  });
});

describe("the loader: wrong password, read and write refusals, mid-start errors", () => {
  const run = (behaviour: Behaviour, store: AppConfigClientLike = storeDown) => {
    const fake = fakeIORedis(behaviour);
    const promise = loadServiceConfig({
      service: SERVICE,
      manifest,
      credentials: CREDS,
      env: { ...ENV },
      appConfigClient: store,
      redis: (url) => connectConfigRedis(fake.Ctor, url),
    });
    return { fake, promise };
  };
  const redisLine = () =>
    stderr
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((l) => l.source === "redis" && l.reason);

  it("a wrong password is unauthorized, the start falls back to env, nothing unhandled, no secret anywhere", async () => {
    const { fake, promise } = run("wrongpass");
    const r = await promise;
    expect(r.source).toBe("env");
    expect(redisLine()).toMatchObject({ reason: "unauthorized", detail: "WRONGPASS" });
    expect(fake.unhandled).toEqual([]);
    noSecretIn(r, configHealthFields(r), stderr);
  });

  it("NOPERM on the read after a good connect: unauthorized", async () => {
    const { fake, promise } = run("noperm-read");
    expect((await promise).source).toBe("env");
    expect(redisLine()).toMatchObject({ reason: "unauthorized", detail: "NOPERM" });
    expect(fake.unhandled).toEqual([]);
  });

  it("NOPERM on the write after a good connect: logged as unauthorized, the store still wins", async () => {
    const { fake, promise } = run("noperm-write", storeUp);
    expect((await promise).source).toBe("app-configuration");
    expect(redisLine()).toMatchObject({ reason: "unauthorized", detail: "NOPERM" });
    expect(fake.unhandled).toEqual([]);
  });

  it("the server closes the connection mid-start: classified from the event, no crash, nothing unhandled", async () => {
    const { fake, promise } = run("reset-on-read");
    expect((await promise).source).toBe("env");
    expect(redisLine()).toMatchObject({ reason: "unreachable", detail: "ECONNRESET" });
    expect(fake.unhandled).toEqual([]);
    noSecretIn(stderr);
  });

  it("a custom factory's own client (not from connectConfigRedis) is watched too", async () => {
    const fake = fakeIORedis("reset-on-read");
    const r = await loadServiceConfig({
      service: SERVICE,
      manifest,
      credentials: CREDS,
      env: { ...ENV },
      appConfigClient: storeDown,
      redis: async (url) =>
        new (fake.Ctor as unknown as new (u: string, o: object) => RedisLike)(url, {}),
    });
    expect(r.source).toBe("env");
    expect(redisLine()).toMatchObject({ reason: "unreachable", detail: "ECONNRESET" });
    expect(fake.unhandled).toEqual([]);
  });

  it("an error event after the loader closed its client is still handled", async () => {
    const { fake, promise } = run("ok");
    await promise;
    const client = fake.instances[0] as unknown as { raise(e: Error): void; disconnected: boolean };
    expect(client.disconnected).toBe(true);
    client.raise(new Error("Connection is closed."));
    expect(fake.unhandled).toEqual([]);
  });

  it("a ready client: the caller's listener is kept, the kit's is removed afterwards, and errors are classified", async () => {
    const fake = fakeIORedis("wrongpass");
    const client = new (
      fake.Ctor as unknown as new (u: string, o: object) => EventEmitter & RedisLike
    )(URL_WITH_PASSWORD, {});
    const mine = vi.fn();
    client.on("error", mine);
    (client as unknown as { get: RedisLike["get"] }).get = async () => {
      (client as unknown as { raise(e: Error): void }).raise(
        new Error("WRONGPASS invalid username-password pair"),
      );
      throw closed();
    };
    await loadServiceConfig({
      service: SERVICE,
      manifest,
      credentials: CREDS,
      env: { ...ENV },
      appConfigClient: storeDown,
      redis: client,
    });
    expect(redisLine()).toMatchObject({ reason: "unauthorized" });
    expect(mine).toHaveBeenCalledTimes(1);
    expect(client.listenerCount("error")).toBe(1);
    expect(client.listeners("error")[0]).toBe(mine);
  });

  it("a custom factory's client that arrives late is watched and closed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const fake = fakeIORedis("ok");
    const late = new (
      fake.Ctor as unknown as new (u: string, o: object) => EventEmitter & RedisLike
    )(URL_WITH_PASSWORD, {});
    try {
      const pending = loadServiceConfig({
        service: SERVICE,
        manifest,
        credentials: CREDS,
        env: { ...ENV },
        appConfigClient: storeDown,
        redis: () =>
          new Promise<RedisLike>((resolve) =>
            setTimeout(() => resolve(late), CONFIG_REDIS_CONNECT_TIMEOUT_MS + 100),
          ),
      });
      await vi.advanceTimersByTimeAsync(CONFIG_REDIS_CONNECT_TIMEOUT_MS + 10);
      expect((await pending).source).toBe("env");
      await vi.advanceTimersByTimeAsync(200);
    } finally {
      vi.useRealTimers();
    }
    expect((late as unknown as { disconnected: boolean }).disconnected).toBe(true);
    (late as unknown as { raise(e: Error): void }).raise(new Error("late"));
    expect(fake.unhandled).toEqual([]);
  });

  it("all sources failing never quotes the Redis URL", async () => {
    const fake = fakeIORedis("wrongpass");
    const err = await loadServiceConfig({
      service: SERVICE,
      manifest,
      credentials: CREDS,
      env: { ...ENV, ACME_JQL: "" },
      appConfigClient: storeDown,
      redis: (url) => connectConfigRedis(fake.Ctor, url),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigUnavailableError);
    expect((err as ConfigUnavailableError).attempts[1]).toMatchObject({
      source: "redis",
      reason: "unauthorized",
    });
    noSecretIn(err, stderr);
    expect(redisKey("local", SERVICE)).toBe("config:v1:local:acme-mcp");
  });
});
