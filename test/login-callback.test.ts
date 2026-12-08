import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  CallbackPortInUseError,
  startCallbackServer,
  startOAuthLogin,
  type CallbackServer,
} from "../src/auth/login.js";

/*
 * Login:
 * - An `error` callback with no `state` (a provider that drops it on
 *   access_denied) cannot end the flow, because any web page or local process
 *   can send one. With `reportUnverifiedErrors`, the browser is told what the
 *   provider said and the flow records it. The login tool reports it; only
 *   the caller's explicit `cancel: true` ends the flow.
 * - `ipv6InUse: "ipv4-only"`: when another process holds [::1]:<port>, listen
 *   on 127.0.0.1 alone and write 127.0.0.1 into the redirect URI, so the
 *   browser never goes to the other process.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const listen = (s: Server, port: number, host: string) =>
  new Promise<void>((res, rej) => {
    s.once("error", rej);
    s.listen(port, host, () => res());
  });

describe("an error callback without state", () => {
  it("default: is ignored as before, and the flow keeps waiting", async () => {
    const cb = await startCallbackServer({ port: 0, expectedState: "s1", timeoutMs: 2000 });
    cleanups.push(() => cb.close());
    const res = await fetch(`http://127.0.0.1:${cb.port}/callback?error=access_denied`);
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/does not belong to the sign-in in progress/);
    expect(cb.unverifiedError?.()).toBeUndefined();
    await fetch(`http://127.0.0.1:${cb.port}/callback?code=c1&state=s1`);
    await expect(cb.code).resolves.toBe("c1");
  });

  it("reported: the browser is told the provider's error, the flow is not ended", async () => {
    const cb = await startCallbackServer({
      port: 0,
      expectedState: "s1",
      timeoutMs: 2000,
      vendorLabel: "Acme",
      reportUnverifiedErrors: true,
    });
    cleanups.push(() => cb.close());
    const res = await fetch(
      `http://127.0.0.1:${cb.port}/callback?error=access_denied%3Cscript%3E&error_description=x`,
    );
    expect(res.status).toBe(400);
    const page = await res.text();
    expect(page).toMatch(/Acme did not complete the sign-in \(access_deniedscript\)/);
    expect(page.toLowerCase()).not.toContain("<script");
    expect(cb.unverifiedError?.()).toBe("access_deniedscript");
    // Not ended: the real browser's callback still signs in.
    await fetch(`http://127.0.0.1:${cb.port}/callback?code=c1&state=s1`);
    await expect(cb.code).resolves.toBe("c1");
  });

  it("reported: a WRONG state with an error is still ignored and not recorded", async () => {
    const cb = await startCallbackServer({
      port: 0,
      expectedState: "s1",
      timeoutMs: 2000,
      reportUnverifiedErrors: true,
    });
    cleanups.push(() => cb.close());
    const res = await fetch(`http://127.0.0.1:${cb.port}/callback?error=x&state=other`);
    expect(await res.text()).toMatch(/does not belong to the sign-in in progress/);
    expect(cb.unverifiedError?.()).toBeUndefined();
  });

  it("a success callback still needs the right state", async () => {
    const cb = await startCallbackServer({
      port: 0,
      expectedState: "s1",
      timeoutMs: 2000,
      reportUnverifiedErrors: true,
    });
    cleanups.push(() => cb.close());
    await fetch(`http://127.0.0.1:${cb.port}/callback?code=evil`);
    await fetch(`http://127.0.0.1:${cb.port}/callback?code=evil&state=wrong`);
    await fetch(`http://127.0.0.1:${cb.port}/callback?code=good&state=s1`);
    await expect(cb.code).resolves.toBe("good");
  });
});

describe("[::1] held by another process", () => {
  async function squatV6(): Promise<number> {
    const squatter = createServer();
    await listen(squatter, 0, "::1");
    cleanups.push(() => squatter.close());
    return (squatter.address() as AddressInfo).port;
  }

  it("default: refuses, as before, because the browser may send the code there", async () => {
    const port = await squatV6();
    await expect(
      startCallbackServer({ port, expectedState: "s", timeoutMs: 1000 }),
    ).rejects.toBeInstanceOf(CallbackPortInUseError);
  });

  it("ipv4-only: listens on 127.0.0.1 alone and says so", async () => {
    const port = await squatV6();
    const cb = await startCallbackServer({
      port,
      expectedState: "s",
      timeoutMs: 1000,
      ipv6InUse: "ipv4-only",
    });
    cleanups.push(() => cb.close());
    expect(cb.ipv4Only).toBe(true);
    expect(cb.servers).toHaveLength(1);
  });

  it("ipv4-only: the redirect URI names 127.0.0.1, never localhost", async () => {
    const port = await squatV6();
    let opened = "";
    const started = await startOAuthLogin({
      vendorLabel: "Acme",
      authorizeUrl: "https://auth.acme.test/authorize",
      tokenUrl: "https://auth.acme.test/token",
      clientId: "cid",
      callbackPort: port,
      timeoutMs: 1000,
      ipv6InUse: "ipv4-only",
      openUrl: (u) => (opened = u),
    });
    cleanups.push(() => started.cancel());
    expect(started.redirectUri).toBe(`http://127.0.0.1:${port}/callback`);
    expect(new URL(opened).searchParams.get("redirect_uri")).toBe(started.redirectUri);
  });

  it("without a squatter, ipv4-only still holds both loopbacks", async () => {
    const cb = await startCallbackServer({
      port: 0,
      expectedState: "s",
      timeoutMs: 1000,
      ipv6InUse: "ipv4-only",
    });
    cleanups.push(() => cb.close());
    expect(cb.ipv4Only).toBe(false);
    expect(cb.servers).toHaveLength(2);
  });
});

describe("CallbackServer keeps its optional members optional", () => {
  it("a server's own fake without the optional members still type-checks", () => {
    const fake: CallbackServer = {
      port: 1,
      server: createServer(),
      servers: [],
      code: Promise.resolve("c"),
      close: () => undefined,
    };
    expect(fake.unverifiedError).toBeUndefined();
    expect(fake.ipv4Only).toBeUndefined();
  });
});
