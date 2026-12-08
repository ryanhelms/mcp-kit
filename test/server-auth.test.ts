import { mkdtempSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireFileLock,
  grantToStoredTokens,
  LOOPBACK_HOST,
  NON_EXPIRING_AT,
  pkcePair,
  startCallbackServer,
  startOAuthLogin,
  TokenStore,
  type StoredTokens,
} from "../src/auth/index.js";
import { fakeFetch, type FakeFetchCall } from "../src/testing/index.js";
import { setLogLevel } from "../src/util/logger.js";

/*
 * The loopback login, the cross-process refresh lock and
 * TokenStore<Extra>.
 */

setLogLevel("error");
const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "kit-auth-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const SECRET = "client-secret-SHOULD-NOT-LEAK";

describe("startCallbackServer", () => {
  it("binds loopback only and takes one code with the right state", async () => {
    const cb = await startCallbackServer({ port: 0, expectedState: "s", vendorLabel: "Acme" });
    expect(cb.server.address()).toMatchObject({ address: LOOPBACK_HOST, family: "IPv4" });
    const res = await fetch(`http://127.0.0.1:${cb.port}/callback?code=c1&state=s`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Signed in to Acme");
    await expect(cb.code).resolves.toBe("c1");
    // Closed after the first callback.
    await expect(fetch(`http://127.0.0.1:${cb.port}/callback?code=c2&state=s`)).rejects.toThrow();
  });

  it("finding 4: ignores a wrong state and keeps waiting for the right one", async () => {
    const cb = await startCallbackServer({ port: 0, expectedState: "s" });
    const wrong = await fetch(`http://127.0.0.1:${cb.port}/callback?code=evil&state=other`);
    expect(wrong.status).toBe(400);
    const wrongError = await fetch(`http://127.0.0.1:${cb.port}/callback?error=denied&state=other`);
    expect(wrongError.status).toBe(400);
    const right = await fetch(`http://127.0.0.1:${cb.port}/callback?code=good&state=s`);
    expect(right.status).toBe(200);
    await expect(cb.code).resolves.toBe("good");
  });

  it("finding 4: an error with the right state ends the flow", async () => {
    const cb = await startCallbackServer({ port: 0, expectedState: "s" });
    await fetch(`http://127.0.0.1:${cb.port}/callback?error=access_denied&state=s`);
    await expect(cb.code).rejects.toThrow(/access_denied/);
  });

  it("times out", async () => {
    const slow = await startCallbackServer({ port: 0, expectedState: "s", timeoutMs: 20 });
    await expect(slow.code).rejects.toThrow(/Timed out/);
  });
});

const ipv6 = await new Promise<boolean>((resolve) => {
  const probe = createServer();
  probe.once("error", () => resolve(false));
  probe.listen(0, "::1", () => probe.close(() => resolve(true)));
});

describe("finding 3: the callback also answers on ::1", () => {
  it.skipIf(!ipv6)("takes the code on [::1], where localhost may resolve", async () => {
    const cb = await startCallbackServer({ port: 0, expectedState: "s" });
    const res = await fetch(`http://[::1]:${cb.port}/callback?code=v6&state=s`);
    expect(res.status).toBe(200);
    await expect(cb.code).resolves.toBe("v6");
  });

  it.skipIf(!ipv6)("refuses to start when another process holds [::1] on the port", async () => {
    const squatter = createServer();
    await new Promise<void>((r) => squatter.listen(0, "::1", () => r()));
    const port = (squatter.address() as AddressInfo).port;
    try {
      await expect(startCallbackServer({ port, expectedState: "s" })).rejects.toThrow(/::1/);
    } finally {
      squatter.close();
    }
  });
});

describe("startOAuthLogin", () => {
  async function run(opts: Partial<Parameters<typeof startOAuthLogin>[0]> = {}) {
    const calls: FakeFetchCall[] = [];
    let opened = "";
    const started = await startOAuthLogin({
      vendorLabel: "Acme",
      authorizeUrl: "https://auth.acme.test/authorize",
      tokenUrl: "https://auth.acme.test/token",
      clientId: "cid",
      clientSecret: SECRET,
      callbackPort: 0,
      scope: "read write",
      fetchImpl: fakeFetch(
        {
          "/token": () => ({
            access_token: "at",
            refresh_token: "rt",
            expires_in: 3600,
            workspace: "w",
          }),
        },
        calls,
      ),
      openUrl: (u) => {
        opened = u;
      },
      ...opts,
    });
    const url = new URL(started.authorizeUrl);
    await fetch(
      `${started.redirectUri.replace("localhost", "127.0.0.1")}?code=code1&state=${url.searchParams.get("state")}`,
    );
    return { started, url, opened, calls, tokens: await started.tokens };
  }

  it("opens the authorize URL and exchanges the code without leaking the secret", async () => {
    const { started, url, opened, calls, tokens } = await run({
      authorizeParams: { owner: "user" },
      pkce: false,
    });
    expect(opened).toBe(started.authorizeUrl);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      owner: "user",
      response_type: "code",
      client_id: "cid",
      scope: "read write",
    });
    expect(url.searchParams.has("code_challenge")).toBe(false);
    expect(started.redirectUri).toMatch(/^http:\/\/localhost:\d+\/callback$/);
    const body = String(calls[0]!.init!.body);
    expect(body).toContain("code=code1");
    expect(body).not.toContain(SECRET);
    expect((calls[0]!.init!.headers as Record<string, string>).Authorization).toMatch(/^Basic /);
    expect(tokens).toMatchObject({ accessToken: "at", refreshToken: "rt", scope: "read write" });
  });

  it("finding 3: sends a PKCE challenge by default, and none when a server opts out", async () => {
    const { url, calls } = await run();
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(String(calls[0]!.init!.body)).toMatch(/code_verifier=/);
    const off = await run({ pkce: false });
    expect(off.url.searchParams.has("code_challenge")).toBe(false);
  });

  it("sends a PKCE challenge, and the verifier at the exchange, as a JSON body when asked", async () => {
    const { url, calls } = await run({ pkce: true, clientSecret: undefined, tokenBody: "json" });
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    const body = JSON.parse(String(calls[0]!.init!.body)) as Record<string, string>;
    expect(body.code_verifier).toMatch(/^[\w-]{43}$/);
    expect(body.client_id).toBe("cid");
  });

  it("Exchanges the code with the secret in a JSON body when asked, and no Basic header", async () => {
    const { calls } = await run({ pkce: false, tokenBody: "json", clientAuth: "body" });
    const headers = calls[0]!.init!.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
    expect(JSON.parse(String(calls[0]!.init!.body))).toMatchObject({
      grant_type: "authorization_code",
      code: "code1",
      client_id: "cid",
      client_secret: SECRET,
    });
  });

  it("keeps vendor fields with a custom toTokens", async () => {
    const { tokens } = await run({
      toTokens: (grant, now) => ({
        ...grantToStoredTokens(grant, "Acme", "", now),
        workspace: grant.workspace,
      }),
    });
    expect(tokens).toMatchObject({ accessToken: "at", workspace: "w" });
  });

  it("refuses to start without its credentials, naming them", async () => {
    await expect(
      startOAuthLogin({
        vendorLabel: "Acme",
        authorizeUrl: "https://a.test/a",
        tokenUrl: "https://a.test/t",
        clientId: "cid",
        requireClientSecret: true,
        callbackPort: 0,
        missingCredentials: { message: "ACME_CLIENT_ID and ACME_CLIENT_SECRET must both be set." },
      }),
    ).rejects.toThrow(/ACME_CLIENT_SECRET/);
  });

  it("pkcePair is S256 of the verifier", () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier).not.toBe(challenge);
    expect(challenge).toMatch(/^[\w-]{43}$/);
  });

  it("grantToStoredTokens stores no expiry as non-expiring and refuses a bad lifetime", () => {
    expect(grantToStoredTokens({ access_token: "a" }, "Acme", "").expiresAt).toBe(NON_EXPIRING_AT);
    expect(() => grantToStoredTokens({ access_token: "a", expires_in: -1 }, "Acme", "")).toThrow(
      /lifetime/,
    );
  });
});

describe("TokenStore<Extra>", () => {
  it("keeps the typed extra fields through a refresh", async () => {
    const dir = tempDir();
    const store = new TokenStore<{ identity: { name: string } }>({
      dir,
      refreshGrant: async () => ({ access_token: "new", expires_in: 3600 }),
    });
    store.save({
      accessToken: "old",
      refreshToken: "r",
      expiresAt: Date.now() - 1,
      scope: "",
      obtainedAt: 0,
      identity: { name: "Ada" },
    });
    expect(await store.getAccessToken()).toBe("new");
    const reread = new TokenStore<{ identity: { name: string } }>({
      dir,
      refreshGrant: async () => ({}),
    });
    expect(reread.load()?.identity.name).toBe("Ada");
  });
});

describe("the cross-process refresh lock", () => {
  function expired(refreshToken: string): StoredTokens {
    return {
      accessToken: "stale",
      refreshToken,
      expiresAt: Date.now() - 1,
      scope: "",
      obtainedAt: 0,
    };
  }

  /**
   * Two stores on one directory stand in for two processes: each has its own
   * cache and its own single-flight. The vendor rotates refresh tokens: the
   * first use of rt-1 issues rt-2, and a second use of rt-1 fails.
   */
  async function twoProcesses(lock: boolean) {
    const dir = tempDir();
    let issued = 1;
    const used: string[] = [];
    const refreshGrant = async (current: StoredTokens) => {
      used.push(current.refreshToken);
      await new Promise((r) => setTimeout(r, 30));
      if (current.refreshToken !== `rt-${issued}`) throw new Error("invalid_grant");
      issued += 1;
      return { access_token: `at-${issued}`, refresh_token: `rt-${issued}`, expires_in: 3600 };
    };
    const opts = { dir, refreshGrant, ...(lock ? { crossProcessLock: { pollMs: 5 } } : {}) };
    const a = new TokenStore(opts);
    const b = new TokenStore(opts);
    a.save(expired("rt-1"));
    b.load();
    const results = await Promise.allSettled([a.getAccessToken(), b.getAccessToken()]);
    return { results, used };
  }

  it("refreshes once between two processes, and both get the new token", async () => {
    const { results, used } = await twoProcesses(true);
    expect(used).toEqual(["rt-1"]);
    expect(results.map((r) => (r.status === "fulfilled" ? r.value : "failed"))).toEqual([
      "at-2",
      "at-2",
    ]);
  });

  it("without the lock, the second process spends a rotated token and fails", async () => {
    const { results, used } = await twoProcesses(false);
    expect(used).toEqual(["rt-1", "rt-1"]);
    expect(results.some((r) => r.status === "rejected")).toBe(true);
  });

  it("takes over a lock left by a dead process", async () => {
    const path = join(tempDir(), "refresh.lock");
    writeFileSync(path, "99999");
    const old = new Date(Date.now() - 60_000);
    utimesSync(path, old, old);
    const held = await acquireFileLock(path, { timeoutMs: 200 });
    await held.release();
  });

  it("gives up on a live lock after its timeout", async () => {
    const path = join(tempDir(), "refresh.lock");
    const held = await acquireFileLock(path);
    await expect(acquireFileLock(path, { timeoutMs: 30, pollMs: 5 })).rejects.toThrow(/Timed out/);
    await held.release();
  });
});
