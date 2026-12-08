import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { cutText, fitItems, jsonBytes, viewHtmlUrl, WIRE_LIMIT_CHARS } from "../src/apps/index.js";
import {
  NON_EXPIRING_AT,
  startOAuthLogin,
  TokenStore,
  type TokenSource,
} from "../src/auth/index.js";
import { VendorClient, type VendorErrorInput } from "../src/client/index.js";
import {
  auditWrite,
  cachedAuditActor,
  createLoginTool,
  createToolTable,
  createWhoamiTool,
  expiryOf,
  type KitToolContext,
  type LoginToolHooks,
} from "../src/primitives/index.js";
import {
  callTool,
  callToolExpectError,
  connectedClient,
  fakeFetch,
  type FakeFetchCall,
} from "../src/testing/index.js";
import { McpKitError, setLogLevel, type AuditEntry } from "../src/util/index.js";
import { acmeProfile, learningConfig } from "./helpers.js";

/*
 * The base vendor client, write audit with a cached actor, the
 * whoami and login frames, the testing helpers and the view helpers.
 */

setLogLevel("error");
const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "kit-tools-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const fixed = (token: string): TokenSource => ({
  getAccessToken: async () => token,
  describe: () => ({ expiresAt: null, scope: null, origin: "request" }),
});

describe("VendorClient", () => {
  const client = (
    fetchImpl: typeof fetch,
    extra: Partial<ConstructorParameters<typeof VendorClient>[0]> = {},
  ) =>
    new VendorClient({
      vendorLabel: "Acme",
      baseUrl: "https://api.acme.test",
      auth: fixed("tok"),
      fetchImpl,
      sleep: async () => undefined,
      defaultHeaders: { "Acme-Version": "1" },
      ...extra,
    });

  it("sends bearer auth, the vendor headers and a JSON body, and refuses redirects", async () => {
    const calls: FakeFetchCall[] = [];
    const api = client(fakeFetch({ "/v1/items": () => ({ id: 1 }) }, calls));
    expect(
      await api.request("/v1/items", { method: "POST", body: { a: 1 }, query: { q: "x" } }),
    ).toEqual({
      id: 1,
    });
    const init = calls[0]!.init!;
    expect(calls[0]!.url).toBe("https://api.acme.test/v1/items?q=x");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer tok",
      "Acme-Version": "1",
      "Content-Type": "application/json",
    });
    expect(init.body).toBe('{"a":1}');
    expect(init.redirect).toBe("error");
  });

  it("trims trailing slashes from the base URL", async () => {
    const calls: FakeFetchCall[] = [];
    await client(fakeFetch({ "/v1": () => ({}) }, calls), {
      baseUrl: "https://api.acme.test///",
    }).request("/v1/x");
    expect(calls[0]!.url).toBe("https://api.acme.test/v1/x");
  });

  it("passes a multipart body through untouched, with no Content-Type of its own", async () => {
    const calls: FakeFetchCall[] = [];
    const form = new FormData();
    form.set("file", new Blob(["hi"]), "a.txt");
    await client(fakeFetch({ "/upload": () => ({}) }, calls)).request("/upload", {
      method: "POST",
      form,
    });
    expect(calls[0]!.init!.body).toBe(form);
    expect((calls[0]!.init!.headers as Record<string, string>)["Content-Type"]).toBeUndefined();
  });

  it("the origin guard refuses a full URL on another origin before reading the token", async () => {
    let read = 0;
    const calls: FakeFetchCall[] = [];
    const api = client(fakeFetch({}, calls), {
      auth: {
        getAccessToken: async () => {
          read += 1;
          return "tok";
        },
        describe: () => ({ expiresAt: null, scope: null, origin: "request" }),
      },
      allowedOrigins: ["https://files.acme.test"],
    });
    await expect(api.request("https://evil.test/v1/items")).rejects.toThrow(
      /Refusing to send a Acme token to https:\/\/evil.test/,
    );
    expect(read).toBe(0);
    expect(calls).toHaveLength(0);
    await api.request("https://files.acme.test/x").catch(() => undefined);
    expect(calls).toHaveLength(1);
  });

  it("hands the error mapper the parsed body and headers, and shaping the response headers", async () => {
    const seen: VendorErrorInput[] = [];
    const api = client(
      fakeFetch({
        "/bad": () =>
          new Response('{"code":"nope"}', { status: 400, headers: { "X-Trace": "t1" } }),
        "/ok": () => new Response('{"a":1}', { status: 200, headers: { "X-Next": "n2" } }),
      }),
      {
        mapError: (input) => {
          seen.push(input);
          return new McpKitError(`mapped ${input.status}`);
        },
      },
    );
    await expect(api.request("/bad")).rejects.toThrow("mapped 400");
    expect(seen[0]).toMatchObject({ status: 400, method: "GET", body: { code: "nope" } });
    expect(seen[0]!.headers.get("X-Trace")).toBe("t1");
    const res = await api.requestWithResponse<{ a: number }>("/ok");
    expect(res.data).toEqual({ a: 1 });
    expect(res.headers.get("X-Next")).toBe("n2");
  });

  it("records the last rate-limit reading and clears it on the next call", async () => {
    let n = 0;
    const api = client(
      fakeFetch({
        "/x": () =>
          new Response("{}", { status: 200, headers: n++ === 0 ? { "Retry-After": "2" } : {} }),
      }),
      {
        policy: {
          rateLimitFrom: (h) => (h.get("Retry-After") ? { retryAfterMs: 2000 } : undefined),
        },
      },
    );
    await api.request("/x");
    expect(api.rateLimit).toEqual({ retryAfterMs: 2000 });
    await api.request("/x");
    expect(api.rateLimit).toBeUndefined();
  });
});

type Ctx = KitToolContext & {
  config: KitToolContext["config"] & { transport?: string; inKubernetes?: boolean };
};

function ctx(
  auth: TokenSource,
  audit: (e: AuditEntry) => void = () => undefined,
  extra: object = {},
): Ctx {
  return {
    config: {
      writesEnabled: true,
      samplingEnabled: false,
      learning: learningConfig(false),
      writesEnvVar: "ACME_MCP_ENABLE_WRITES",
      transport: "stdio",
      inKubernetes: false,
      ...extra,
    },
    auth,
    audit,
    fetchImpl: fakeFetch({}),
  };
}

describe("audit for hand-written write tools", () => {
  it("looks each caller up once, and never caches a failure", async () => {
    let lookups = 0;
    let fail = true;
    const actor = cachedAuditActor<Ctx>(async () => {
      lookups += 1;
      if (fail) throw new Error("down");
      return "ada@acme.test";
    });
    expect(await actor(ctx(fixed("a")))).toBe("unknown");
    fail = false;
    expect(await actor(ctx(fixed("a")))).toBe("ada@acme.test");
    expect(await actor(ctx(fixed("a")))).toBe("ada@acme.test");
    expect(await actor(ctx(fixed("b")))).toBe("ada@acme.test");
    expect(lookups).toBe(3);
  });

  it("writes the entry before the write, and refuses the write when it cannot", async () => {
    const entries: AuditEntry[] = [];
    await auditWrite(
      ctx(fixed("a"), (e) => entries.push(e)),
      {
        tool: "acme_create",
        params: { title: "T" },
        actor: async () => "ada",
        vendorLabel: "Acme",
      },
    );
    expect(entries[0]).toMatchObject({ tool: "acme_create", actor: "ada", params: { title: "T" } });
    await expect(
      auditWrite(
        ctx(fixed("a"), () => {
          throw new Error("disk full");
        }),
        { tool: "acme_create", params: {}, actor: async () => "ada", vendorLabel: "Acme" },
      ),
    ).rejects.toThrow(/acme_create was refused: .* nothing was sent to Acme/);
  });

  it("expiryOf reads a non-expiring grant as null", () => {
    expect(expiryOf(NON_EXPIRING_AT)).toBeNull();
    expect(expiryOf(NON_EXPIRING_AT - 5)).toBeNull();
    expect(expiryOf(0)).toBe("1970-01-01T00:00:00.000Z");
  });
});

function serverWith(tools: ReturnType<typeof createWhoamiTool<Ctx>>[], c: Ctx): McpServer {
  const server = new McpServer({ name: "acme", version: "0" });
  createToolTable<Ctx>({
    tools,
    profile: { ...acmeProfile(), extraTools: [] } as never,
    auditActor: async () => "t",
  }).register(server, c);
  return server;
}

describe("createWhoamiTool", () => {
  it("reports the identity, the token origin, writes, and a stored grant's expiry", async () => {
    const dir = tempDir();
    const store = new TokenStore({ dir, refreshGrant: async () => ({}) });
    store.save({
      accessToken: "a",
      refreshToken: "",
      expiresAt: NON_EXPIRING_AT,
      scope: "",
      obtainedAt: 0,
    });
    const tool = createWhoamiTool<Ctx>({
      prefix: "acme",
      vendorLabel: "Acme",
      identity: async () => ({ user: "ada" }),
    });
    const client = await connectedClient(serverWith([tool], ctx(store)));
    expect(await callTool(client, "acme_whoami")).toMatchObject({
      data: {
        user: "ada",
        tokenOrigin: "machine-store",
        writesEnabled: true,
        tokenExpiresAt: null,
      },
    });
  });
});

describe("createLoginTool", () => {
  const hooks: LoginToolHooks = { openUrl: () => undefined, timeoutMs: 2000 };
  const login = (calls: FakeFetchCall[] = []) =>
    createLoginTool<Ctx>({
      prefix: "acme",
      vendorLabel: "Acme",
      hooks,
      noStore: { message: "This server uses ACME_MCP_TOKEN, so there is nothing to sign in to." },
      start: (c, h) =>
        startOAuthLogin({
          vendorLabel: "Acme",
          authorizeUrl: "https://auth.acme.test/authorize",
          tokenUrl: "https://auth.acme.test/token",
          clientId: "cid",
          clientSecret: "sec",
          callbackPort: 0,
          fetchImpl: fakeFetch(
            { "/token": () => ({ access_token: "at", refresh_token: "rt", expires_in: 3600 }) },
            calls,
          ),
          ...h,
        }),
    });

  it("refuses over HTTP, in Kubernetes, and with no store", async () => {
    const store = new TokenStore({ dir: tempDir(), refreshGrant: async () => ({}) });
    const http = await connectedClient(
      serverWith([login()], ctx(store, undefined, { transport: "http" })),
    );
    expect(await callToolExpectError(http, "acme_login")).toMatch(/stdio/);
    const k8s = await connectedClient(
      serverWith([login()], ctx(store, undefined, { inKubernetes: true })),
    );
    expect(await callToolExpectError(k8s, "acme_login")).toMatch(/Kubernetes/);
    const fixedToken = await connectedClient(serverWith([login()], ctx(fixed("t"))));
    expect(await callToolExpectError(fixedToken, "acme_login")).toMatch(/ACME_MCP_TOKEN/);
  });

  it("finding 5: reports a sign-in already in progress when the callback port is taken", async () => {
    const squatter = createServer();
    await new Promise<void>((r) => squatter.listen(0, "127.0.0.1", () => r()));
    const port = (squatter.address() as AddressInfo).port;
    try {
      const store = new TokenStore({ dir: tempDir(), refreshGrant: async () => ({}) });
      const busy = createLoginTool<Ctx>({
        prefix: "acme",
        vendorLabel: "Acme",
        hooks,
        start: (_c, h) =>
          startOAuthLogin({
            vendorLabel: "Acme",
            authorizeUrl: "https://auth.acme.test/authorize",
            tokenUrl: "https://auth.acme.test/token",
            clientId: "cid",
            callbackPort: port,
            ...h,
          }),
      });
      const client = await connectedClient(serverWith([busy], ctx(store)));
      const out = (await callTool(client, "acme_login")) as { data: { status: string } };
      expect(out.data.status).toBe("sign_in_in_progress");
    } finally {
      squatter.close();
    }
  });

  // An `error` callback with no `state` cannot end the flow (any
  // page or local process can send one). With reportUnverifiedErrors the
  // flow records it and the login tool reports it as a field on
  // waiting_for_browser; the flow ends only when the caller passes
  // cancel: true (allowCancel), and never while a code is being exchanged.
  const reporting = (
    report: boolean,
    allowCancel: boolean,
    fetchImpl: typeof fetch = fakeFetch({
      "/token": () => ({ access_token: "at", refresh_token: "rt", expires_in: 3600 }),
    }),
  ) =>
    createLoginTool<Ctx>({
      prefix: "acme",
      vendorLabel: "Acme",
      hooks,
      ...(allowCancel ? { allowCancel: true } : {}),
      start: (_c, h) =>
        startOAuthLogin({
          vendorLabel: "Acme",
          authorizeUrl: "https://auth.acme.test/authorize",
          tokenUrl: "https://auth.acme.test/token",
          clientId: "cid",
          clientSecret: "sec",
          callbackPort: 0,
          fetchImpl,
          ...(report ? { reportUnverifiedErrors: true } : {}),
          ...h,
        }),
    });
  type LoginOut = {
    data: {
      status: string;
      error?: string;
      redirectUri?: string;
      authorizeUrl?: string;
      providerError?: string;
      exchanging?: boolean;
    };
    hint?: string;
  };
  const local = (redirectUri: string) => redirectUri.replace("localhost", "127.0.0.1");
  const stateless = (redirectUri: string) => fetch(`${local(redirectUri)}?error=access_denied`);
  const realCallback = (first: LoginOut) =>
    fetch(
      `${local(first.data.redirectUri!)}?code=c&state=${new URL(first.data.authorizeUrl!).searchParams.get("state")}`,
    );

  it("default: a stateless error callback leaves the flow waiting, as in 0.10", async () => {
    const store = new TokenStore({ dir: tempDir(), refreshGrant: async () => ({}) });
    const client = await connectedClient(serverWith([reporting(false, false)], ctx(store)));
    const first = (await callTool(client, "acme_login")) as LoginOut;
    await stateless(first.data.redirectUri!);
    const next = (await callTool(client, "acme_login")) as LoginOut;
    expect(next.data).not.toHaveProperty("providerError");
    expect(next.data.status).toBe("waiting_for_browser");
  });

  it("default: the login tool takes no cancel argument", async () => {
    const store = new TokenStore({ dir: tempDir(), refreshGrant: async () => ({}) });
    const client = await connectedClient(serverWith([reporting(true, false)], ctx(store)));
    const tool = (await client.listTools()).tools.find((t) => t.name === "acme_login");
    expect(tool?.inputSchema.properties ?? {}).toEqual({});
  });

  it("A stray error only reports; a progress check never cancels", async () => {
    const store = new TokenStore({ dir: tempDir(), refreshGrant: async () => ({}) });
    const client = await connectedClient(serverWith([reporting(true, true)], ctx(store)));
    const first = (await callTool(client, "acme_login")) as LoginOut;
    await stateless(first.data.redirectUri!);
    // The model checks progress, as the tool tells it to.
    const check = (await callTool(client, "acme_login")) as LoginOut;
    expect(check.data).toMatchObject({
      status: "waiting_for_browser",
      providerError: "access_denied",
    });
    expect(check.hint).toMatch(/cancel: true/);
    // The person never chose anything: the real callback still signs in.
    await realCallback(first);
    for (let i = 0; i < 50 && !store.load(); i++) await new Promise((r) => setTimeout(r, 10));
    const done = (await callTool(client, "acme_login")) as LoginOut;
    expect(done.data.status).toBe("signed_in");
  });

  it("cancel: true ends the flow, frees the port, and a retry starts afresh", async () => {
    const store = new TokenStore({ dir: tempDir(), refreshGrant: async () => ({}) });
    const client = await connectedClient(serverWith([reporting(true, true)], ctx(store)));
    const first = (await callTool(client, "acme_login")) as LoginOut;
    await stateless(first.data.redirectUri!);
    const cancelled = (await callTool(client, "acme_login", { cancel: true })) as LoginOut;
    expect(cancelled.data.status).toBe("cancelled");
    expect(cancelled.data.providerError).toBe("access_denied");
    await expect(realCallback(first)).rejects.toThrow();
    const again = (await callTool(client, "acme_login")) as LoginOut;
    expect(again.data.status).toBe("browser_opened");
  });

  it("cancel: true never interrupts a code being exchanged", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = (async () => {
      await gate;
      return new Response(
        JSON.stringify({ access_token: "at", refresh_token: "rt", expires_in: 3600 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const store = new TokenStore({ dir: tempDir(), refreshGrant: async () => ({}) });
    const client = await connectedClient(serverWith([reporting(true, true, slow)], ctx(store)));
    const first = (await callTool(client, "acme_login")) as LoginOut;
    await realCallback(first);
    const refused = (await callTool(client, "acme_login", { cancel: true })) as LoginOut;
    expect(refused.data).toMatchObject({ status: "waiting_for_browser", exchanging: true });
    release();
    for (let i = 0; i < 50 && !store.load(); i++) await new Promise((r) => setTimeout(r, 10));
    const done = (await callTool(client, "acme_login")) as LoginOut;
    expect(done.data.status).toBe("signed_in");
    expect(store.load()?.accessToken).toBe("at");
  });

  it("opens the browser, then stores the grant and reports signed_in", async () => {
    const store = new TokenStore({ dir: tempDir(), refreshGrant: async () => ({}) });
    const client = await connectedClient(serverWith([login()], ctx(store)));
    const first = (await callTool(client, "acme_login")) as {
      data: { status: string; authorizeUrl: string; redirectUri: string };
    };
    expect(first.data.status).toBe("browser_opened");
    const waiting = (await callTool(client, "acme_login")) as { data: { status: string } };
    expect(waiting.data.status).toBe("waiting_for_browser");
    const state = new URL(first.data.authorizeUrl).searchParams.get("state");
    await fetch(
      `${first.data.redirectUri.replace("localhost", "127.0.0.1")}?code=c&state=${state}`,
    );
    for (let i = 0; i < 50 && !store.load(); i++) await new Promise((r) => setTimeout(r, 10));
    const done = (await callTool(client, "acme_login")) as { data: { status: string } };
    expect(done.data).toMatchObject({ status: "signed_in" });
    expect(store.load()?.accessToken).toBe("at");
  });
});

describe("testing helpers", () => {
  it("fakeFetch routes longest-first, records calls, and falls back to a 404", async () => {
    const calls: FakeFetchCall[] = [];
    const f = fakeFetch(
      { "/a": () => ({ which: "short" }), "/a/b": () => ({ which: "long" }) },
      { calls },
    );
    expect(await (await f("https://x.test/a/b")).json()).toEqual({ which: "long" });
    expect((await f("https://x.test/zzz")).status).toBe(404);
    expect(calls.map((c) => c.url)).toEqual(["https://x.test/a/b", "https://x.test/zzz"]);
  });
});

describe("view helpers", () => {
  it("viewHtmlUrl climbs to the built view, and names where it looked when missing", () => {
    const root = tempDir();
    mkdirSync(join(root, "views", "table", "dist"), { recursive: true });
    writeFileSync(join(root, "views", "table", "dist", "index.html"), "<!doctype html>");
    mkdirSync(join(root, "dist"), { recursive: true });
    const from = pathToFileURL(join(root, "dist", "index.js"));
    expect(viewHtmlUrl("table", from).pathname).toMatch(/views\/table\/dist\/index\.html$/);
    expect(() => viewHtmlUrl("page", from)).toThrow(/page view is not built/);
  });

  it("cutText and fitItems cut to the limit and count what they left out", () => {
    expect(cutText("héllo", 3)).toEqual({ text: "hé…", cut: true });
    expect(cutText("hi", 3)).toEqual({ text: "hi", cut: false });
    const rows = Array.from({ length: 100 }, (_, i) => ({ id: i, name: "x".repeat(50) }));
    const fit = fitItems(rows, 1000, { total: 100 });
    expect(fit.items.length + fit.omitted).toBe(100);
    expect(jsonBytes({ total: 100, items: fit.items })).toBeLessThanOrEqual(1000);
    expect(WIRE_LIMIT_CHARS).toBe(32_000);
  });
});
