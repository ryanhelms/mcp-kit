import { afterAll, describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runHttp, type HttpHandle, type HttpTransportOptions } from "../src/transport/http.js";
import { setLogLevel } from "../src/util/index.js";

/*
 * `resourceMetadataUrl`. Claude finds a connector's sign-in by
 * reading `resource_metadata` from the 401's WWW-Authenticate header (RFC 9728),
 * so every 401 runHttp writes must be able to carry it. Unset, every header is
 * byte-identical to what 0.16.0 sent: no server that does not set it may change.
 */

setLogLevel("error");
const handles: HttpHandle[] = [];
afterAll(async () => {
  await Promise.all(handles.map((h) => h.close()));
});

const server = () => new McpServer({ name: "kit-test", version: "0.0.0" });

async function start(opts: Partial<HttpTransportOptions> = {}) {
  const handle = await runHttp({
    serverName: "kit-test",
    httpAuth: "bearer",
    httpPort: 0,
    httpHost: "127.0.0.1",
    buildServer: () => server(),
    ...opts,
  });
  handles.push(handle);
  return `http://127.0.0.1:${handle.port}`;
}

const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
const post = (base: string, headers: Record<string, string> = {}, body = ping) =>
  fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body,
  });

const URL_UNDER_TEST =
  "https://connector.dev.example.localhost/.well-known/oauth-protected-resource";
const SUFFIX = `, resource_metadata="${URL_UNDER_TEST}"`;

// The header each 401 path sends today, with the option unset.
const MISSING = 'Bearer realm="kit-test"';
const refused = (error: string) => `Bearer realm="kit-test", error="${error}"`;

/** Every way runHttp answers 401, with the header it sends when the option is unset. */
const paths: {
  name: string;
  opts: Partial<HttpTransportOptions>;
  headers: Record<string, string>;
  body?: string;
  expected: string;
}[] = [
  {
    name: "no bearer, nothing open (refused before the body is read)",
    opts: {},
    headers: {},
    expected: MISSING,
  },
  {
    name: "no bearer, open methods set but the call is not one of them (refused after the body is read)",
    opts: { openMethods: ["initialize"] },
    headers: {},
    expected: MISSING,
  },
  {
    name: "no bearer, openUiResources on but the call is not a ui:// read",
    opts: { openUiResources: true },
    headers: {},
    expected: MISSING,
  },
  {
    name: "a bearer that verifyBearer refuses",
    opts: { verifyBearer: () => ({ ok: false as const }) },
    headers: { Authorization: "Bearer wrong" },
    expected: refused("invalid_token"),
  },
  {
    name: "a bearer that verifyBearer refuses as insufficient_scope",
    opts: { verifyBearer: () => ({ ok: false as const, error: "insufficient_scope" as const }) },
    headers: { Authorization: "Bearer wrong" },
    expected: refused("insufficient_scope"),
  },
  {
    name: "a bearer check that throws",
    opts: {
      verifyBearer: () => {
        throw new Error("jwks unreachable");
      },
    },
    headers: { Authorization: "Bearer t" },
    expected: refused("invalid_token"),
  },
  {
    name: "an Authorization header that is not a usable bearer, with a check set",
    // openMethods keeps the no-bearer refusal from answering first.
    opts: { verifyBearer: () => ({ ok: true as const }), openMethods: ["ping"] },
    headers: { Authorization: "Basic Zm9v" },
    expected: refused("invalid_request"),
  },
];

describe("resourceMetadataUrl unset: every 401 header is what 0.16.0 sent", () => {
  for (const path of paths) {
    it(path.name, async () => {
      const base = await start(path.opts);
      const res = await post(base, path.headers, path.body);
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toBe(path.expected);
    });
  }

  it("a server built without the option never writes the parameter", async () => {
    const seen: (string | null)[] = [];
    for (const path of paths) {
      const base = await start(path.opts);
      seen.push((await post(base, path.headers, path.body)).headers.get("WWW-Authenticate"));
    }
    expect(seen.filter((h) => h?.includes("resource_metadata"))).toEqual([]);
    expect(seen).toHaveLength(paths.length);
  });
});

describe("resourceMetadataUrl set: every 401 carries it", () => {
  for (const path of paths) {
    it(path.name, async () => {
      const base = await start({ ...path.opts, resourceMetadataUrl: URL_UNDER_TEST });
      const res = await post(base, path.headers, path.body);
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toBe(`${path.expected}${SUFFIX}`);
    });
  }

  it("keeps the 401 body, status and Connection handling as they were", async () => {
    const plain = await start({ verifyBearer: () => ({ ok: false as const, message: "Nope." }) });
    const withUrl = await start({
      verifyBearer: () => ({ ok: false as const, message: "Nope." }),
      resourceMetadataUrl: URL_UNDER_TEST,
    });
    const a = await post(plain, { Authorization: "Bearer t" });
    const b = await post(withUrl, { Authorization: "Bearer t" });
    expect(b.status).toBe(a.status);
    expect(await b.json()).toEqual(await a.json());
    expect(b.headers.get("Connection")).toBe(a.headers.get("Connection"));
    expect(b.headers.get("Content-Type")).toBe(a.headers.get("Content-Type"));
  });

  it("builds no server on a refusal, and still lets an accepted bearer through", async () => {
    const buildServer = vi.fn(() => server());
    const base = await start({
      buildServer,
      verifyBearer: (token) => ({ ok: token === "good" }) as { ok: true },
      resourceMetadataUrl: URL_UNDER_TEST,
    });
    expect((await post(base, { Authorization: "Bearer bad" })).status).toBe(401);
    expect(buildServer).not.toHaveBeenCalled();
    const ok = await post(base, { Authorization: "Bearer good" });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("WWW-Authenticate")).toBeNull();
    expect(buildServer).toHaveBeenCalledTimes(1);
  });

  it("is not sent on a response that is not a 401", async () => {
    const base = await start({ resourceMetadataUrl: URL_UNDER_TEST });
    const notAllowed = await fetch(`${base}/mcp`, { method: "GET" });
    expect(notAllowed.status).toBe(405);
    expect(notAllowed.headers.get("WWW-Authenticate")).toBeNull();
    const missing = await fetch(`${base}/nope`);
    expect(missing.status).toBe(404);
    expect(missing.headers.get("WWW-Authenticate")).toBeNull();
  });

  it("accepts an http URL, for a server on loopback", async () => {
    const url = "http://127.0.0.1:8080/.well-known/oauth-protected-resource/mcp";
    const base = await start({ resourceMetadataUrl: url });
    const res = await post(base);
    expect(res.headers.get("WWW-Authenticate")).toBe(`${MISSING}, resource_metadata="${url}"`);
  });

  it("is accepted in local mode, where it is never sent (local mode has no 401)", async () => {
    const base = await start({ httpAuth: "local", resourceMetadataUrl: URL_UNDER_TEST });
    const res = await post(base);
    expect(res.status).toBe(200);
    expect(res.headers.get("WWW-Authenticate")).toBeNull();
  });
});

describe("resourceMetadataUrl is checked at startup", () => {
  // The value is written inside a quoted header parameter, so anything that
  // could close the quote, add a parameter or add a header must stop the
  // server before it listens, not reach a client.
  const refusedValues: [string, string][] = [
    ["an empty string", ""],
    ["whitespace only", "   "],
    ["a relative path", "/.well-known/oauth-protected-resource"],
    ["not a URL", "not a url"],
    ["a scheme other than http(s)", "ftp://connector.example/meta"],
    ["a javascript: URL", "javascript:alert(1)"],
    ["a double quote that would close the parameter", 'https://a.example/x", error="x'],
    ["a backslash", "https://a.example/x\\y"],
    ["a line break that would add a header", "https://a.example/x\r\nSet-Cookie: a=b"],
    ["a bare line feed", "https://a.example/x\nSet-Cookie: a=b"],
    ["a tab", "https://a.example/x\ty"],
    ["a space", "https://a.example/x y"],
    ["a NUL", "https://a.example/x\u0000"],
    ["a non-ASCII character", "https://a.example/é"],
    ["leading whitespace", " https://a.example/x"],
  ];
  for (const [label, value] of refusedValues) {
    it(`refuses ${label}`, async () => {
      await expect(
        runHttp({
          serverName: "kit-test",
          httpAuth: "bearer",
          httpPort: 0,
          httpHost: "127.0.0.1",
          buildServer: () => server(),
          resourceMetadataUrl: value,
        }),
      ).rejects.toThrow(/resourceMetadataUrl/);
    });
  }

  it("says what a valid value is", async () => {
    await expect(
      runHttp({
        serverName: "kit-test",
        httpAuth: "bearer",
        httpPort: 0,
        httpHost: "127.0.0.1",
        buildServer: () => server(),
        resourceMetadataUrl: "ftp://x.example/",
      }),
    ).rejects.toThrow(/resourceMetadataUrl.*http\(s\)/s);
  });
});
