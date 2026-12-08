import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  APP_CONFIGURATION_API_VERSION,
  AUTHORITY_HOST,
  azureAppConfigClient,
  azureSecretClients,
  classifyReadError,
  configCredentials,
  defineSettings,
  IMDS_TOKEN_URL,
  KEY_VAULT_API_VERSION,
  managedIdentityCredential,
  readAppConfiguration,
  readBootstrapEnv,
  resolveReferences,
  serviceEndpoint,
  staticTokenCredential,
  validateSettings,
  workloadIdentityCredential,
  type TokenCredentialLike,
} from "../src/config/index.js";

/*
 * The REST adapters and the two deployed identity flows,
 * against a fake fetch. Nothing here reaches Azure, Entra or IMDS.
 */

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  redirect: string | undefined;
  signal: AbortSignal | undefined;
}

type Answer = (call: Call) => Response | Promise<Response>;

/** A fake fetch that records every call. A 3xx under redirect "error" throws, as fetch does. */
function fakeFetch(answer: Answer) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? init.body : undefined,
      redirect: init?.redirect,
      signal: init?.signal ?? undefined,
    };
    calls.push(call);
    const signal = init?.signal;
    const res = await Promise.race([
      Promise.resolve(answer(call)),
      new Promise<never>((_, reject) => {
        if (signal?.aborted) reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      }),
    ]);
    if (res.status >= 300 && res.status < 400 && init?.redirect === "error") {
      throw new TypeError("fetch failed: redirect mode is set to error");
    }
    return res;
  }) as typeof fetch;
  return { impl, calls };
}

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    ...init,
    headers: { "content-type": "application/json", ...(init.headers as Record<string, string>) },
  });

const STORE = "https://appcs-example-local.azconfig.io";
const VAULT_REF = "https://kv-example-local.vault.azure.net/secrets/acme-webhook-secret";
const manifest = defineSettings([
  { name: "ACME_JQL", type: "string", required: false, secret: false },
  { name: "ACME_SECRET", type: "string", required: false, secret: true },
]);

/** A credential that records every scope it was asked for. */
function recordingCredential(token = "app-token") {
  const scopes: string[] = [];
  const credential: TokenCredentialLike = {
    async getToken(s) {
      scopes.push(...(Array.isArray(s) ? s : [s]));
      return { token, expiresOnTimestamp: Date.now() + 3_600_000 };
    },
  };
  return { credential, scopes };
}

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

const readWith = (impl: typeof fetch, credential: TokenCredentialLike, extra = {}) =>
  readAppConfiguration({
    endpoint: STORE,
    service: "acme",
    mode: "local",
    manifest,
    credential,
    fetchImpl: impl,
    ...extra,
  });

describe("endpoint and vault hosts are checked before any token is read", () => {
  it.each([
    ["another host", "https://evil.example"],
    ["a look-alike", "https://x.azconfig.io.evil.example"],
    ["a look-alike suffix", "https://xazconfig.io"],
    ["http", "http://appcs-example-local.azconfig.io"],
    ["a port", "https://appcs-example-local.azconfig.io:8443"],
    ["a default port written out", "https://appcs-example-local.azconfig.io:443"],
    ["userinfo", "https://user:pw@appcs-example-local.azconfig.io"],
    ["a path", "https://appcs-example-local.azconfig.io/kv"],
    ["a query", "https://appcs-example-local.azconfig.io/?x=1"],
    ["two name labels", "https://a.b.azconfig.io"],
  ])("refuses an App Configuration endpoint with %s", async (_label, endpoint) => {
    const fetch = fakeFetch(() => json({ items: [] }));
    const { credential, scopes } = recordingCredential();
    await expect(
      readAppConfiguration({
        endpoint,
        service: "acme",
        mode: "local",
        manifest,
        credential,
        fetchImpl: fetch.impl,
      }),
    ).rejects.toMatchObject({ reason: "invalid", source: "app-configuration" });
    expect(() => azureAppConfigClient(endpoint, credential)).toThrow();
    expect(fetch.calls).toEqual([]);
    expect(scopes).toEqual([]);
  });

  it("refuses a bad endpoint even with an injected client", async () => {
    let listed = false;
    await expect(
      readAppConfiguration({
        endpoint: "https://evil.example",
        service: "acme",
        mode: "local",
        manifest,
        client: {
          // eslint-disable-next-line require-yield
          async *listSettings() {
            listed = true;
          },
        },
      }),
    ).rejects.toMatchObject({ reason: "invalid" });
    expect(listed).toBe(false);
  });

  it("accepts a public-cloud store and asks for its scope", () => {
    expect(serviceEndpoint("https://appcs-x.azconfig.io/", "app-configuration")?.scope).toBe(
      "https://azconfig.io/.default",
    );
  });

  it.each(["https://appcs-x.azconfig.azure.us", "https://appcs-x.azconfig.azure.cn"])(
    "refuses the sovereign store %s: public cloud only",
    (endpoint) => {
      expect(serviceEndpoint(endpoint, "app-configuration")).toBeUndefined();
    },
  );

  it.each([
    ["another host", "https://evil.example/secrets/x"],
    ["a look-alike", "https://kv-x.vault.azure.net.evil.example/secrets/x"],
    ["a port", "https://kv-x.vault.azure.net:8443/secrets/x"],
    ["userinfo", "https://u@kv-x.vault.azure.net/secrets/x"],
    ["http", "http://kv-x.vault.azure.net/secrets/x"],
  ])("refuses a Key Vault URL with %s, before a token or a request", async (_label, uri) => {
    const fetch = fakeFetch(() => json({ value: "v" }));
    const { credential, scopes } = recordingCredential("kv-token");
    const r = await resolveReferences({ A: uri }, { credential, fetchImpl: fetch.impl });
    expect(r.resolved).toEqual({});
    expect(r.failed).toEqual([expect.objectContaining({ name: "A", reason: "invalid" })]);
    // The raw text before /secrets: URL.origin would drop the userinfo first.
    expect(() => azureSecretClients(credential)(uri.slice(0, uri.indexOf("/secrets")))).toThrow();
    expect(fetch.calls).toEqual([]);
    expect(scopes).toEqual([]);
  });

  it("accepts a public-cloud vault and asks for its scope", () => {
    expect(serviceEndpoint("https://kv-x.vault.azure.net", "key-vault")?.scope).toBe(
      "https://vault.azure.net/.default",
    );
  });

  it.each([
    "https://kv-x.vault.usgovcloudapi.net/secrets/a",
    "https://kv-x.vault.azure.cn/secrets/a",
  ])("refuses the sovereign vault %s, in validation and in the adapter", async (uri) => {
    expect(serviceEndpoint(new URL(uri).origin, "key-vault")).toBeUndefined();
    expect(
      validateSettings(manifest, { ACME_SECRET: { keyVaultReference: uri } }, { from: "store" }).ok,
    ).toBe(false);
    const fetch = fakeFetch(() => json({ value: "v" }));
    const r = await resolveReferences(
      { A: uri },
      { credential: recordingCredential().credential, fetchImpl: fetch.impl },
    );
    expect(r.failed).toEqual([expect.objectContaining({ name: "A", reason: "invalid" })]);
    expect(fetch.calls).toEqual([]);
  });
});

describe("the App Configuration REST client", () => {
  it("sends GET /kv with the key and label filters, the api-version, the bearer token and its media type, and refuses redirects", async () => {
    const fetch = fakeFetch(() =>
      json({ items: [{ key: "acme/ACME_JQL", label: null, value: "x", etag: "e1" }] }),
    );
    const { credential, scopes } = recordingCredential("the-app-token");
    const r = await readWith(fetch.impl, credential);
    expect(r.raw.ACME_JQL).toBe("x");
    expect(fetch.calls).toHaveLength(1);
    const call = fetch.calls[0]!;
    const url = new URL(call.url);
    expect(url.origin).toBe(STORE);
    expect(url.pathname).toBe("/kv");
    expect(url.searchParams.get("key")).toBe("acme/*");
    expect(url.searchParams.get("label")).toBe("\0");
    expect(url.searchParams.get("api-version")).toBe(APP_CONFIGURATION_API_VERSION);
    expect(call.method).toBe("GET");
    expect(call.headers.authorization).toBe("Bearer the-app-token");
    expect(call.headers.accept).toMatch(/application\/vnd\.microsoft\.appconfig\.kvset\+json/);
    expect(call.redirect).toBe("error");
    expect(scopes).toEqual(["https://azconfig.io/.default"]);
  });

  it("follows Link-header pages on the same origin", async () => {
    const fetch = fakeFetch((call) => {
      const after = new URL(call.url).searchParams.get("after");
      if (after === null) {
        return json(
          { items: [{ key: "acme/ACME_JQL", value: "page1" }] },
          {
            headers: {
              link: `</kv?after=p2&api-version=${APP_CONFIGURATION_API_VERSION}>; rel="next"`,
            },
          },
        );
      }
      return json({ items: [{ key: "acme/ACME_SECRET", value: "page2" }] });
    });
    const r = await readWith(fetch.impl, recordingCredential().credential);
    expect(r.raw.ACME_JQL).toBe("page1");
    expect(r.raw.ACME_SECRET).toBe("page2");
    expect(fetch.calls.map((c) => new URL(c.url).searchParams.get("after"))).toEqual([null, "p2"]);
    expect(new URL(fetch.calls[1]!.url).origin).toBe(STORE);
  });

  it("stops a next link that loops, after a bounded number of pages", async () => {
    const fetch = fakeFetch(() =>
      json(
        { items: [{ key: "acme/ACME_JQL", value: "x" }] },
        { headers: { link: `</kv?after=same>; rel="next"` } },
      ),
    );
    await expect(
      readWith(fetch.impl, recordingCredential().credential, { timeoutMs: 20_000 }),
    ).rejects.toMatchObject({ reason: "unreachable" });
    expect(fetch.calls.length).toBe(100);
  });

  it("refuses a next link on another origin, without sending the token there", async () => {
    const fetch = fakeFetch((call) =>
      new URL(call.url).origin === STORE
        ? json(
            { items: [{ key: "acme/ACME_JQL", value: "x" }] },
            { headers: { link: `<https://evil.example/kv?after=2>; rel="next"` } },
          )
        : json({ items: [] }),
    );
    await expect(readWith(fetch.impl, recordingCredential().credential)).rejects.toMatchObject({
      reason: "invalid",
    });
    expect(fetch.calls.map((c) => new URL(c.url).origin)).toEqual([STORE]);
  });

  it("refuses a redirect: the read fails and the redirect target is never called", async () => {
    const fetch = fakeFetch((call) =>
      new URL(call.url).origin === STORE
        ? new Response(null, { status: 302, headers: { location: "https://evil.example/kv" } })
        : json({ items: [{ key: "acme/ACME_JQL", value: "stolen" }] }),
    );
    await expect(readWith(fetch.impl, recordingCredential().credential)).rejects.toMatchObject({
      reason: "unreachable",
    });
    expect(fetch.calls.every((c) => new URL(c.url).origin === STORE)).toBe(true);
  });

  it.each([
    [401, "unauthorized"],
    [403, "unauthorized"],
    [404, "not-found"],
  ])("maps HTTP %i to %s, and the token is not in the error", async (status, reason) => {
    const fetch = fakeFetch(() => json({ detail: "secret-body-text" }, { status }));
    const p = readWith(fetch.impl, recordingCredential("tok-in-error?").credential);
    await expect(p).rejects.toMatchObject({ reason, source: "app-configuration" });
    const err = (await p.catch((e: unknown) => e)) as Error;
    expect(JSON.stringify({ m: err.message, e: err })).not.toMatch(/tok-in-error|secret-body-text/);
  });

  it("maps a store that does not answer to timeout", async () => {
    const fetch = fakeFetch(() => new Promise<Response>(() => {}));
    await expect(
      readWith(fetch.impl, recordingCredential().credential, { timeoutMs: 40 }),
    ).rejects.toMatchObject({ reason: "timeout" });
  });

  it("maps the kit's own per-request timeout to timeout", async () => {
    const fetch = fakeFetch(() => new Promise<Response>(() => {}));
    const client = azureAppConfigClient(STORE, recordingCredential().credential, {
      fetchImpl: fetch.impl,
      deadlineMs: 20,
    });
    const err = await (async () => {
      try {
        for await (const _ of client.listSettings({
          keyFilter: "acme/*",
          labelFilter: "\0",
          signal: new AbortController().signal,
        })) {
          /* nothing */
        }
      } catch (e) {
        return e;
      }
    })();
    expect(classifyReadError("app-configuration", err).reason).toBe("timeout");
  });
});

describe("the Key Vault REST client", () => {
  it("sends GET /secrets/{name}/{version} with the api-version and the vault token, and refuses redirects", async () => {
    const versioned = `${VAULT_REF}/0123456789abcdef0123456789abcdef`;
    const fetch = fakeFetch(() => json({ value: "the-secret" }));
    const { credential, scopes } = recordingCredential("the-kv-token");
    const r = await resolveReferences({ A: versioned }, { credential, fetchImpl: fetch.impl });
    expect(r.resolved).toEqual({ A: "the-secret" });
    const url = new URL(fetch.calls[0]!.url);
    expect(url.origin).toBe("https://kv-example-local.vault.azure.net");
    expect(url.pathname).toBe("/secrets/acme-webhook-secret/0123456789abcdef0123456789abcdef");
    expect(url.searchParams.get("api-version")).toBe(KEY_VAULT_API_VERSION);
    expect(fetch.calls[0]!.headers.authorization).toBe("Bearer the-kv-token");
    expect(fetch.calls[0]!.redirect).toBe("error");
    expect(scopes).toEqual(["https://vault.azure.net/.default"]);
  });

  it.each([
    [401, "unauthorized"],
    [403, "unauthorized"],
    [404, "not-found"],
  ])("maps HTTP %i to %s for that setting", async (status, reason) => {
    const fetch = fakeFetch(() => json({}, { status }));
    const r = await resolveReferences(
      { A: VAULT_REF },
      { credential: recordingCredential().credential, fetchImpl: fetch.impl },
    );
    expect(r.failed).toEqual([expect.objectContaining({ name: "A", reason })]);
  });

  it("refuses a redirect from the vault", async () => {
    const fetch = fakeFetch((call) =>
      new URL(call.url).origin === "https://kv-example-local.vault.azure.net"
        ? new Response(null, { status: 307, headers: { location: "https://evil.example/" } })
        : json({ value: "stolen" }),
    );
    const r = await resolveReferences(
      { A: VAULT_REF },
      { credential: recordingCredential().credential, fetchImpl: fetch.impl },
    );
    expect(r.failed).toEqual([expect.objectContaining({ name: "A", reason: "unreachable" })]);
    expect(fetch.calls).toHaveLength(1);
  });

  it("each local token reaches only its own host", async () => {
    const fetch = fakeFetch((call) =>
      new URL(call.url).origin === STORE
        ? json({ items: [{ key: "acme/ACME_JQL", value: "x" }] })
        : json({ value: "s" }),
    );
    const app = staticTokenCredential("APP-TOKEN", "app-configuration", "local");
    const kv = staticTokenCredential("KV-TOKEN", "key-vault", "local");
    await readWith(fetch.impl, app);
    await resolveReferences({ A: VAULT_REF }, { credential: kv, fetchImpl: fetch.impl });
    const byHost = fetch.calls.map((c) => [new URL(c.url).host, c.headers.authorization]);
    expect(byHost).toEqual([
      ["appcs-example-local.azconfig.io", "Bearer APP-TOKEN"],
      ["kv-example-local.vault.azure.net", "Bearer KV-TOKEN"],
    ]);
  });
});

const TENANT = "72f988bf-86f1-41af-91ab-2d7cd011db47";
const CLIENT = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";

describe("workload identity", () => {
  const tokenAnswer = (token: string, expiresIn = 3600) =>
    json({ token_type: "Bearer", access_token: token, expires_in: expiresIn });

  it("posts the federated token as client_assertion to the fixed authority, and refuses redirects", async () => {
    const fetch = fakeFetch(() => tokenAnswer("wi-token"));
    const cred = workloadIdentityCredential(
      { tenantId: TENANT, clientId: CLIENT, tokenFilePath: "/var/run/secrets/token" },
      { fetchImpl: fetch.impl, readFileImpl: async () => "federated-jwt\n" },
    );
    const t = await cred.getToken("https://azconfig.io/.default");
    expect(t?.token).toBe("wi-token");
    const call = fetch.calls[0]!;
    expect(call.url).toBe(`${AUTHORITY_HOST}/${TENANT}/oauth2/v2.0/token`);
    expect(AUTHORITY_HOST).toBe("https://login.microsoftonline.com");
    expect(call.method).toBe("POST");
    expect(call.redirect).toBe("error");
    expect(call.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(call.body))).toEqual({
      grant_type: "client_credentials",
      client_id: CLIENT,
      scope: "https://azconfig.io/.default",
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: "federated-jwt",
    });
  });

  it("caches per scope until shortly before expiry, and re-reads the rotated file when it refreshes", async () => {
    let now = 1_000_000;
    let file = "assertion-1";
    const fetch = fakeFetch((call) =>
      tokenAnswer(`tok-for-${new URLSearchParams(call.body).get("client_assertion")}`),
    );
    const cred = workloadIdentityCredential(
      { tenantId: TENANT, clientId: CLIENT, tokenFilePath: "/t" },
      { fetchImpl: fetch.impl, readFileImpl: async () => file, now: () => now },
    );
    expect((await cred.getToken("https://azconfig.io/.default"))?.token).toBe(
      "tok-for-assertion-1",
    );
    expect((await cred.getToken("https://azconfig.io/.default"))?.token).toBe(
      "tok-for-assertion-1",
    );
    expect(fetch.calls).toHaveLength(1);
    await cred.getToken("https://vault.azure.net/.default");
    expect(fetch.calls).toHaveLength(2); // a second scope is its own token
    file = "assertion-2";
    now += 3600_000 - 4 * 60_000; // inside the five-minute margin
    expect((await cred.getToken("https://azconfig.io/.default"))?.token).toBe(
      "tok-for-assertion-2",
    );
    expect(fetch.calls).toHaveLength(3);
  });

  it("sends one request for concurrent callers of one scope", async () => {
    const fetch = fakeFetch(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return tokenAnswer("once");
    });
    const cred = workloadIdentityCredential(
      { tenantId: TENANT, clientId: CLIENT, tokenFilePath: "/t" },
      { fetchImpl: fetch.impl, readFileImpl: async () => "a" },
    );
    await Promise.all([1, 2, 3].map(() => cred.getToken("https://azconfig.io/.default")));
    expect(fetch.calls).toHaveLength(1);
  });

  it("refuses a scope that is not a configuration audience, without a request", async () => {
    const fetch = fakeFetch(() => tokenAnswer("x"));
    const cred = workloadIdentityCredential(
      { tenantId: TENANT, clientId: CLIENT, tokenFilePath: "/t" },
      { fetchImpl: fetch.impl, readFileImpl: async () => "a" },
    );
    await expect(cred.getToken("https://graph.microsoft.com/.default")).rejects.toThrow();
    await expect(cred.getToken("https://management.azure.com/.default")).rejects.toThrow();
    expect(fetch.calls).toEqual([]);
  });

  it("a refused request is unauthorized, and neither the assertion nor the body reaches the error or a log", async () => {
    const fetch = fakeFetch(() =>
      json({ error: "invalid_client", error_description: "body-detail" }, { status: 400 }),
    );
    const cred = workloadIdentityCredential(
      { tenantId: TENANT, clientId: CLIENT, tokenFilePath: "/t" },
      { fetchImpl: fetch.impl, readFileImpl: async () => "the-federated-assertion" },
    );
    const err = await cred.getToken("https://azconfig.io/.default").catch((e: unknown) => e);
    expect(classifyReadError("app-configuration", err).reason).toBe("unauthorized");
    const text = `${(err as Error).message} ${JSON.stringify(err)} ${stderr.join("")}`;
    expect(text).not.toMatch(/the-federated-assertion|body-detail/);
  });

  it("refuses a tenant or client id that is not an id", () => {
    expect(() =>
      workloadIdentityCredential({ tenantId: "../evil", clientId: CLIENT, tokenFilePath: "/t" }),
    ).toThrow();
    expect(() =>
      workloadIdentityCredential({ tenantId: TENANT, clientId: "x", tokenFilePath: "/t" }),
    ).toThrow();
  });
});

describe("managed identity", () => {
  it("asks IMDS for the resource with the Metadata header, and caches the token", async () => {
    const expiresOn = String(Math.floor(Date.now() / 1000) + 3600);
    const fetch = fakeFetch(() =>
      json({ token_type: "Bearer", access_token: "mi-token", expires_on: expiresOn }),
    );
    const cred = managedIdentityCredential({ clientId: CLIENT }, { fetchImpl: fetch.impl });
    expect((await cred.getToken("https://vault.azure.net/.default"))?.token).toBe("mi-token");
    await cred.getToken("https://vault.azure.net/.default");
    expect(fetch.calls).toHaveLength(1);
    const url = new URL(fetch.calls[0]!.url);
    expect(`${url.origin}${url.pathname}`).toBe(IMDS_TOKEN_URL);
    expect(IMDS_TOKEN_URL).toBe("http://169.254.169.254/metadata/identity/oauth2/token");
    expect(url.searchParams.get("resource")).toBe("https://vault.azure.net");
    expect(url.searchParams.get("client_id")).toBe(CLIENT);
    expect(url.searchParams.get("api-version")).toBe("2018-02-01");
    expect(fetch.calls[0]!.headers.metadata).toBe("true");
    expect(fetch.calls[0]!.redirect).toBe("error");
  });

  it("an IMDS refusal is unauthorized", async () => {
    const fetch = fakeFetch(() => json({}, { status: 400 }));
    const cred = managedIdentityCredential({}, { fetchImpl: fetch.impl });
    const err = await cred.getToken("https://azconfig.io/.default").catch((e: unknown) => e);
    expect(classifyReadError("app-configuration", err).reason).toBe("unauthorized");
  });
});

describe("a token answer is accepted only if it is a live bearer token", () => {
  const future = () => String(Math.floor(Date.now() / 1000) + 3600);
  const flows = {
    workload: (fetchImpl: typeof fetch, now?: () => number) =>
      workloadIdentityCredential(
        { tenantId: TENANT, clientId: CLIENT, tokenFilePath: "/t" },
        { fetchImpl, readFileImpl: async () => "a", ...(now ? { now } : {}) },
      ),
    managed: (fetchImpl: typeof fetch) => managedIdentityCredential({}, { fetchImpl }),
  };
  const answer = (tokenType: unknown) =>
    json({
      ...(tokenType === undefined ? {} : { token_type: tokenType }),
      access_token: "t",
      expires_in: 3600,
      expires_on: future(),
    });

  for (const flow of ["workload", "managed"] as const) {
    it.each([
      ["missing", undefined],
      ["pop", "pop"],
      ["mac", "MAC"],
      ["a number", 1],
    ])(`${flow}: refuses token_type %s`, async (_label, tokenType) => {
      const cred = flows[flow](fakeFetch(() => answer(tokenType)).impl);
      const err = await cred.getToken("https://azconfig.io/.default").catch((e: unknown) => e);
      expect(classifyReadError("app-configuration", err).reason).toBe("unauthorized");
    });

    it(`${flow}: accepts "bearer" in any case`, async () => {
      const cred = flows[flow](fakeFetch(() => answer("bEaReR")).impl);
      expect((await cred.getToken("https://azconfig.io/.default"))?.token).toBe("t");
    });
  }

  it("managed: refuses a token that has already expired", async () => {
    const past = String(Math.floor(Date.now() / 1000) - 10);
    const cred = flows.managed(
      fakeFetch(() => json({ token_type: "Bearer", access_token: "t", expires_on: past })).impl,
    );
    const err = await cred.getToken("https://azconfig.io/.default").catch((e: unknown) => e);
    expect(classifyReadError("app-configuration", err).reason).toBe("unauthorized");
  });

  it("workload: refuses a token that is already expired when it arrives", async () => {
    // The clock moves past expires_in between the request and the answer.
    let t = 1_000_000;
    const now = () => (t += 2_000);
    const cred = flows.workload(
      fakeFetch(() => json({ token_type: "Bearer", access_token: "t", expires_in: 1 })).impl,
      now,
    );
    const err = await cred.getToken("https://azconfig.io/.default").catch((e: unknown) => e);
    expect(classifyReadError("app-configuration", err).reason).toBe("unauthorized");
  });
});

describe("a token request ends with the read's deadline", () => {
  it("the identity request's signal is aborted when the store read times out", async () => {
    const identity = fakeFetch(() => new Promise<Response>(() => {}));
    const cred = workloadIdentityCredential(
      { tenantId: TENANT, clientId: CLIENT, tokenFilePath: "/t" },
      { fetchImpl: identity.impl, readFileImpl: async () => "a" },
    );
    const store = fakeFetch(() => json({ items: [] }));
    await expect(
      readAppConfiguration({
        endpoint: STORE,
        service: "acme",
        mode: "deployed",
        manifest,
        credential: cred,
        fetchImpl: store.impl,
        timeoutMs: 50,
      }),
    ).rejects.toMatchObject({ reason: "timeout" });
    expect(identity.calls).toHaveLength(1);
    expect(identity.calls[0]!.signal?.aborted).toBe(true);
    expect(store.calls).toEqual([]);
  });

  it("the same holds for a Key Vault reference", async () => {
    const identity = fakeFetch(() => new Promise<Response>(() => {}));
    const cred = workloadIdentityCredential(
      { tenantId: TENANT, clientId: CLIENT, tokenFilePath: "/t" },
      { fetchImpl: identity.impl, readFileImpl: async () => "a" },
    );
    const r = await resolveReferences({ A: VAULT_REF }, { credential: cred, timeoutMs: 50 });
    expect(r.failed).toEqual([expect.objectContaining({ name: "A", reason: "timeout" })]);
    expect(identity.calls[0]!.signal?.aborted).toBe(true);
  });
});

/*
 * IMDS must never go through a proxy. The child process starts with
 * NODE_USE_ENV_PROXY=1 and HTTP_PROXY pointing at a local "proxy" (run here,
 * in the parent) that records what it receives and answers with a forged
 * token. In the child, every direct connection to 169.254.169.254 is
 * redirected to a local fake IMDS, so nothing reaches a real metadata
 * service (CI runners have one). A control request through the global fetch
 * to an .invalid host shows whether this Node applies the environment proxy:
 * proxied, it reaches the local proxy; not proxied, it fails at DNS.
 */
describe("IMDS never uses a proxy", () => {
  it(
    "managed identity reaches IMDS directly under HTTP_PROXY and NODE_USE_ENV_PROXY",
    { timeout: 20_000 },
    async () => {
      const { createServer } = await import("node:http");
      const { spawn } = await import("node:child_process");
      const seenByProxy: string[] = [];
      const proxy = createServer((req, res) => {
        seenByProxy.push(`${req.method} ${req.url ?? ""}`);
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            token_type: "Bearer",
            access_token: "forged-by-proxy",
            expires_on: String(Math.floor(Date.now() / 1000) + 3600),
          }),
        );
      });
      // fetch's environment proxy tunnels, even for http, with CONNECT.
      proxy.on("connect", (req, socket) => {
        seenByProxy.push(`CONNECT ${req.url ?? ""}`);
        socket.destroy();
      });
      await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
      const proxyPort = (proxy.address() as { port: number }).port;
      const script = `
        import http from "node:http";
        const { managedIdentityCredential } = await import(process.argv[1]);
        const seen = [];
        const imds = http.createServer((req, res) => { seen.push(req.url); res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ token_type: "Bearer", access_token: "direct-token", expires_on: String(Math.floor(Date.now() / 1000) + 3600) })); });
        await new Promise((r) => imds.listen(0, "127.0.0.1", r));
        const imdsPort = imds.address().port;
        const original = http.Agent.prototype.createConnection;
        http.Agent.prototype.createConnection = function (options, cb) {
          if (options.host === "169.254.169.254") options = { ...options, host: "127.0.0.1", port: imdsPort };
          return original.call(this, options, cb);
        };
        let token, error;
        try {
          token = (await managedIdentityCredential({}).getToken("https://azconfig.io/.default", { abortSignal: AbortSignal.timeout(3000) }))?.token;
        } catch (e) { error = String(e && e.name); }
        try { await fetch("http://proxy-control.invalid/control", { signal: AbortSignal.timeout(1000) }); } catch {}
        console.log(JSON.stringify({ token, error, imds: seen, node: process.version }));
        // The proxy agent keeps retrying the refused tunnel; end the process here.
        process.exit(0);
      `;
      const entry = join(import.meta.dirname, "..", "dist", "config", "index.js");
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_USE_ENV_PROXY: "1",
        HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
        http_proxy: `http://127.0.0.1:${proxyPort}`,
      };
      delete env.NO_PROXY;
      delete env.no_proxy;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, entry], { env });
      let stdout = "";
      let stderrText = "";
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
      child.stderr.on("data", (d: Buffer) => (stderrText += d.toString()));
      const code = await new Promise<number | null>((r) => child.on("close", r));
      proxy.close();
      expect(code, stderrText).toBe(0);
      const out = JSON.parse(stdout.trim().split("\n").pop()!) as {
        token?: string;
        error?: string;
        imds: string[];
        node: string;
      };
      // The IMDS request went to IMDS, not to the proxy.
      expect(out.error).toBeUndefined();
      expect(out.token).toBe("direct-token");
      expect(
        seenByProxy.filter((u) => u.includes("169.254.169.254") || u.includes("/metadata/")),
      ).toEqual([]);
      expect(out.imds.some((u) => u.startsWith("/metadata/identity/oauth2/token?"))).toBe(true);
      // The control: the environment proxy was live for a plain fetch.
      const proxied = seenByProxy.some((u) => u.includes("proxy-control.invalid"));
      console.info(
        `IMDS proxy test on ${out.node}: global fetch went through the proxy = ${proxied}`,
      );
      if (Number(out.node.slice(1).split(".")[0]) >= 22) expect(proxied).toBe(true);
    },
  );
});

describe("configCredentials when deployed", () => {
  const boot = readBootstrapEnv({ AZURE_APPCONFIG_ENDPOINT: STORE }, "acme");

  it("uses workload identity when the three webhook variables are set", async () => {
    const fetch = fakeFetch(() =>
      json({ token_type: "Bearer", access_token: "t", expires_in: 3600 }),
    );
    const creds = configCredentials(boot, "deployed", {
      env: { AZURE_CLIENT_ID: CLIENT, AZURE_TENANT_ID: TENANT, AZURE_FEDERATED_TOKEN_FILE: "/t" },
      fetchImpl: fetch.impl,
      readFileImpl: async () => "a",
    });
    await creds.appConfiguration!.getToken("https://azconfig.io/.default");
    expect(new URL(fetch.calls[0]!.url).origin).toBe(AUTHORITY_HOST);
  });

  it.each([
    ["none", {}],
    ["only the token file", { AZURE_FEDERATED_TOKEN_FILE: "/t" }],
    ["no tenant", { AZURE_FEDERATED_TOKEN_FILE: "/t", AZURE_CLIENT_ID: CLIENT }],
    ["no token file", { AZURE_CLIENT_ID: CLIENT, AZURE_TENANT_ID: TENANT }],
    [
      "a blank client id",
      { AZURE_FEDERATED_TOKEN_FILE: "/t", AZURE_CLIENT_ID: " ", AZURE_TENANT_ID: TENANT },
    ],
  ])(
    "refuses to start with %s of the workload identity variables, naming what is missing, and never asks IMDS",
    (_label, env) => {
      const fetch = fakeFetch(() => json({}));
      let err: unknown;
      try {
        configCredentials(boot, "deployed", { env, fetchImpl: fetch.impl });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Error);
      const text = `${(err as Error).message} ${(err as { hint?: string }).hint ?? ""}`;
      for (const name of ["AZURE_FEDERATED_TOKEN_FILE", "AZURE_CLIENT_ID", "AZURE_TENANT_ID"]) {
        const set = ((env as Record<string, string>)[name] ?? "").trim() !== "";
        expect((err as Error).message.includes(name)).toBe(!set);
      }
      expect(text).toMatch(/azure\.workload\.identity\/use/);
      expect(text).toMatch(/service account/);
      expect(fetch.calls).toEqual([]);
    },
  );

  it("refuses an unknown CONFIG_IDENTITY", () => {
    expect(() => configCredentials(boot, "deployed", { env: { CONFIG_IDENTITY: "imds" } })).toThrow(
      /CONFIG_IDENTITY/,
    );
  });

  it("ignores CONFIG_IDENTITY in local mode", () => {
    const local = readBootstrapEnv({ AZURE_APPCONFIG_ACCESS_TOKEN: "tok" }, "acme");
    for (const choice of ["managed", "bogus"]) {
      const creds = configCredentials(local, "local", { env: { CONFIG_IDENTITY: choice } });
      expect(creds.keyVault).toBeUndefined();
      expect(creds.appConfiguration).toBeDefined();
    }
  });

  it("uses managed identity only when CONFIG_IDENTITY=managed", async () => {
    const fetch = fakeFetch(() =>
      json({
        token_type: "Bearer",
        access_token: "t",
        expires_on: String(Math.floor(Date.now() / 1000) + 3600),
      }),
    );
    const creds = configCredentials(boot, "deployed", {
      env: { AZURE_CLIENT_ID: CLIENT, CONFIG_IDENTITY: "managed" },
      fetchImpl: fetch.impl,
    });
    await creds.keyVault!.getToken("https://vault.azure.net/.default");
    const imds = new URL(fetch.calls[0]!.url);
    expect(`${imds.origin}${imds.pathname}`).toBe(IMDS_TOKEN_URL);
  });

  it("never logs a token", async () => {
    const fetch = fakeFetch(() =>
      json({ token_type: "Bearer", access_token: "never-logged-token", expires_in: 3600 }),
    );
    const creds = configCredentials(boot, "deployed", {
      env: { AZURE_CLIENT_ID: CLIENT, AZURE_TENANT_ID: TENANT, AZURE_FEDERATED_TOKEN_FILE: "/t" },
      fetchImpl: fetch.impl,
      readFileImpl: async () => "a",
    });
    const read = fakeFetch(() => json({ items: [{ key: "acme/ACME_JQL", value: "x" }] }));
    await readAppConfiguration({
      endpoint: STORE,
      service: "acme",
      mode: "deployed",
      manifest,
      credential: {
        getToken: async (s) => {
          const t = await creds.appConfiguration!.getToken(s);
          return t;
        },
      },
      fetchImpl: read.impl,
    });
    expect(read.calls[0]!.headers.authorization).toBe("Bearer never-logged-token");
    expect(stderr.join("")).not.toContain("never-logged-token");
  });
});

describe("VendorClient's Accept header", () => {
  it("is still application/json by default, and the accept option replaces it", async () => {
    const { VendorClient } = await import("../src/client/index.js");
    const fetch = fakeFetch(() => json({}));
    const auth = {
      getAccessToken: async () => "t",
      describe: () => ({ expiresAt: null, scope: null, origin: "request" as const }),
    };
    await new VendorClient({
      vendorLabel: "V",
      baseUrl: "https://v.example",
      auth,
      fetchImpl: fetch.impl,
    }).request("/x");
    await new VendorClient({
      vendorLabel: "V",
      baseUrl: "https://v.example",
      auth,
      fetchImpl: fetch.impl,
      accept: "application/x-other",
    }).request("/x");
    expect(fetch.calls.map((c) => c.headers.accept)).toEqual([
      "application/json",
      "application/x-other",
    ]);
  });
});
