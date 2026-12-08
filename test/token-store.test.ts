import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NON_EXPIRING_AT,
  TokenStore,
  grantExpiresAt,
  type StoredTokens,
} from "../src/auth/tokenStore.js";
import { AuthRequiredError } from "../src/util/errors.js";

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "kit-tokens-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tokens(expiresInMs: number): StoredTokens {
  return {
    accessToken: "at-1",
    refreshToken: "rt-1",
    expiresAt: Date.now() + expiresInMs,
    scope: "data:read",
    obtainedAt: Date.now(),
  };
}

describe("TokenStore", () => {
  it("round-trips tokens encrypted at rest (no plaintext token on disk)", async () => {
    const dir = tempDir();
    const store = new TokenStore({ dir, refreshGrant: async () => ({}) });
    store.save(tokens(3_600_000));
    const raw = readFileSync(join(dir, "tokens.json"), "utf8");
    expect(raw).not.toContain("at-1");
    expect(raw).not.toContain("rt-1");
    const fresh = new TokenStore({ dir, refreshGrant: async () => ({}) });
    await expect(fresh.getAccessToken()).resolves.toBe("at-1");
  });

  it("treats a corrupt file as absent and demands re-login with the vendor hint", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "tokens.json"), "not json");
    const store = new TokenStore({
      dir,
      refreshGrant: async () => ({}),
      loginHint: "Run `npm run login`.",
    });
    await expect(store.getAccessToken()).rejects.toThrow(AuthRequiredError);
    await expect(store.getAccessToken()).rejects.toThrow(/no stored tokens/);
  });

  it("refuses a file written under an unsupported header version", () => {
    const dir = tempDir();
    const store = new TokenStore({ dir, refreshGrant: async () => ({}) });
    store.save(tokens(3_600_000));
    const file = JSON.parse(readFileSync(join(dir, "tokens.json"), "utf8")) as { v: number };
    file.v = 2;
    writeFileSync(join(dir, "tokens.json"), JSON.stringify(file));
    const fresh = new TokenStore({ dir, refreshGrant: async () => ({}) });
    expect(fresh.load()).toBeNull();
  });

  it("refreshes inside the 120s window, single-flight for concurrent callers", async () => {
    const dir = tempDir();
    const refreshGrant = vi.fn(async () => ({
      access_token: "at-2",
      refresh_token: "rt-2",
      expires_in: 3600,
    }));
    const store = new TokenStore({ dir, refreshGrant });
    store.save(tokens(30_000)); // inside the refresh window
    const [a, b, c] = await Promise.all([
      store.getAccessToken(),
      store.getAccessToken(),
      store.getAccessToken(),
    ]);
    expect([a, b, c]).toEqual(["at-2", "at-2", "at-2"]);
    expect(refreshGrant).toHaveBeenCalledTimes(1); // shared refresh
  });

  it("keeps the old refresh token when the vendor omits one (rotation fallback)", async () => {
    const dir = tempDir();
    const store = new TokenStore({
      dir,
      refreshGrant: async () => ({ access_token: "at-2", expires_in: 3600 }),
    });
    store.save(tokens(30_000));
    await store.getAccessToken();
    expect(store.load()?.refreshToken).toBe("rt-1");
  });

  it("keeps the rotated refresh token from every refresh response, across restarts", async () => {
    const dir = tempDir();
    let n = 1;
    const seen: string[] = [];
    const refreshGrant = vi.fn(async (current: StoredTokens) => {
      seen.push(current.refreshToken);
      n += 1;
      // Lifetime inside the refresh window, so the next call refreshes again.
      return { access_token: `at-${n}`, refresh_token: `rt-${n}`, expires_in: 60 };
    });
    const store = new TokenStore({ dir, refreshGrant });
    store.save(tokens(30_000));
    await store.getAccessToken();
    await store.getAccessToken();
    expect(seen).toEqual(["rt-1", "rt-2"]);
    const fresh = new TokenStore({ dir, refreshGrant });
    expect(fresh.load()?.refreshToken).toBe("rt-3");
  });

  describe("grants with no expiry", () => {
    it("stores a grant with no expires_in as non-expiring when the server opts in", async () => {
      const dir = tempDir();
      const refreshGrant = vi.fn(async () => ({ access_token: "at-2", refresh_token: "rt-2" }));
      const store = new TokenStore({ dir, refreshGrant, acceptNonExpiringGrants: true });
      store.save(tokens(30_000));
      await expect(store.getAccessToken()).resolves.toBe("at-2");
      expect(store.load()?.expiresAt).toBe(NON_EXPIRING_AT);
      expect(store.load()?.refreshToken).toBe("rt-2");
      // A later call, and a later process, use the stored token: no refresh storm.
      await expect(store.getAccessToken()).resolves.toBe("at-2");
      const fresh = new TokenStore({ dir, refreshGrant, acceptNonExpiringGrants: true });
      await expect(fresh.getAccessToken()).resolves.toBe("at-2");
      expect(refreshGrant).toHaveBeenCalledTimes(1);
    });

    it("treats a null expires_in as missing, too", async () => {
      const dir = tempDir();
      const store = new TokenStore({
        dir,
        refreshGrant: async () => ({ access_token: "at-2", expires_in: null }),
        acceptNonExpiringGrants: true,
      });
      store.save(tokens(30_000));
      await store.getAccessToken();
      expect(store.load()?.expiresAt).toBe(NON_EXPIRING_AT);
    });

    it("still rejects a present but unusable lifetime when non-expiring grants are accepted", async () => {
      const dir = tempDir();
      const store = new TokenStore({
        dir,
        refreshGrant: async () => ({ access_token: "at-2", expires_in: 0 }),
        acceptNonExpiringGrants: true,
      });
      store.save(tokens(30_000));
      await expect(store.getAccessToken()).rejects.toThrow(/unusable lifetime/);
    });

    it("the sentinel is finite, survives JSON and is a valid Date", () => {
      expect(Number.isFinite(NON_EXPIRING_AT)).toBe(true);
      expect(JSON.parse(JSON.stringify({ t: NON_EXPIRING_AT })).t).toBe(NON_EXPIRING_AT);
      expect(() => new Date(NON_EXPIRING_AT).toISOString()).not.toThrow();
    });

    it("grantExpiresAt maps a lifetime, a missing lifetime and a bad one", () => {
      expect(grantExpiresAt(3600, 1_000)).toBe(3_601_000);
      expect(grantExpiresAt(undefined, 1_000)).toBe(NON_EXPIRING_AT);
      expect(grantExpiresAt(null, 1_000)).toBe(NON_EXPIRING_AT);
      expect(() => grantExpiresAt(0, 1_000)).toThrow(RangeError);
      expect(() => grantExpiresAt("soon", 1_000)).toThrow(RangeError);
    });
  });

  it.each([
    [{ expires_in: 3600 }, /no access token/],
    [{ access_token: "", expires_in: 3600 }, /no access token/],
    [{ access_token: "at-2" }, /unusable lifetime/],
    [{ access_token: "at-2", expires_in: "soon" }, /unusable lifetime/],
    [{ access_token: "at-2", expires_in: 0 }, /unusable lifetime/],
  ])("rejects a degenerate refresh body %j instead of poisoning the cache", async (body, msg) => {
    const dir = tempDir();
    const store = new TokenStore({ dir, refreshGrant: async () => body });
    store.save(tokens(30_000));
    await expect(store.getAccessToken()).rejects.toThrow(msg);
    // The cache still holds the previous (valid-shape) grant, not the junk.
    expect(store.load()?.accessToken).toBe("at-1");
  });

  it("returns the current token untouched outside the refresh window", async () => {
    const dir = tempDir();
    const refreshGrant = vi.fn(async () => ({}));
    const store = new TokenStore({ dir, refreshGrant });
    store.save(tokens(3_600_000));
    await expect(store.getAccessToken()).resolves.toBe("at-1");
    expect(refreshGrant).not.toHaveBeenCalled();
  });

  describe("a rotated grant whose save fails", () => {
    const diskFull = () =>
      Object.assign(new Error("ENOSPC: no space left on device, write '/x/tokens.json'"), {
        code: "ENOSPC",
      });
    const rotating = () => {
      let n = 1;
      const seen: string[] = [];
      const refreshGrant = vi.fn(async (current: StoredTokens) => {
        seen.push(current.refreshToken);
        n += 1;
        return { access_token: `at-${n}`, refresh_token: `rt-${n}`, expires_in: 3600 };
      });
      return { seen, refreshGrant };
    };
    const onDisk = (dir: string) => new TokenStore({ dir, refreshGrant: async () => ({}) }).load();

    it("serves the new token when save throws once, and persists it on the next attempt", async () => {
      const dir = tempDir();
      const { refreshGrant } = rotating();
      const store = new TokenStore({ dir, refreshGrant });
      store.save(tokens(30_000));
      const real = store.save.bind(store);
      vi.spyOn(store, "save")
        .mockImplementationOnce(() => {
          throw diskFull();
        })
        .mockImplementation(real);
      await expect(store.getAccessToken()).resolves.toBe("at-2");
      expect(onDisk(dir)?.refreshToken).toBe("rt-2");
      expect(refreshGrant).toHaveBeenCalledTimes(1);
    });

    it("keeps the grant in memory while every save fails, and refreshes from it, not the spent token", async () => {
      const dir = tempDir();
      const { seen, refreshGrant } = rotating();
      const store = new TokenStore({ dir, refreshGrant });
      store.save(tokens(30_000));
      const real = store.save.bind(store);
      const save = vi.spyOn(store, "save").mockImplementation(() => {
        throw diskFull();
      });
      await expect(store.getAccessToken()).resolves.toBe("at-2");
      // The disk still holds the spent rt-1; this process has rt-2.
      expect(onDisk(dir)?.refreshToken).toBe("rt-1");
      expect(store.load()?.refreshToken).toBe("rt-2");
      await expect(store.getAccessToken()).resolves.toBe("at-2");
      expect(refreshGrant).toHaveBeenCalledTimes(1);

      // The disk recovers: the next call writes the kept grant.
      save.mockImplementation(real);
      await expect(store.getAccessToken()).resolves.toBe("at-2");
      expect(onDisk(dir)?.refreshToken).toBe("rt-2");
      expect(seen).toEqual(["rt-1"]);
    });

    it("refreshes again from the in-memory grant when it expires before the disk recovers", async () => {
      const dir = tempDir();
      let n = 1;
      const seen: string[] = [];
      const store = new TokenStore({
        dir,
        refreshGrant: async (current) => {
          seen.push(current.refreshToken);
          n += 1;
          // Inside the refresh window, so every call refreshes.
          return { access_token: `at-${n}`, refresh_token: `rt-${n}`, expires_in: 60 };
        },
      });
      store.save(tokens(30_000));
      vi.spyOn(store, "save").mockImplementation(() => {
        throw diskFull();
      });
      await store.getAccessToken();
      await store.getAccessToken();
      expect(seen).toEqual(["rt-1", "rt-2"]);
    });

    it("under the lock, refreshes from the in-memory grant, not the spent one on disk", async () => {
      const dir = tempDir();
      let n = 1;
      const seen: string[] = [];
      const store = new TokenStore({
        dir,
        crossProcessLock: { pollMs: 5 },
        refreshGrant: async (current) => {
          seen.push(current.refreshToken);
          n += 1;
          return { access_token: `at-${n}`, refresh_token: `rt-${n}`, expires_in: 60 };
        },
      });
      store.save(tokens(30_000));
      vi.spyOn(store, "save").mockImplementation(() => {
        throw diskFull();
      });
      await store.getAccessToken();
      await store.getAccessToken();
      expect(seen).toEqual(["rt-1", "rt-2"]);
      store.clear();
      expect(existsSync(store.refreshLockPath())).toBe(false);
    });

    it("never surfaces the filesystem error to the caller", async () => {
      const dir = tempDir();
      const store = new TokenStore({ dir, refreshGrant: rotating().refreshGrant });
      store.save(tokens(30_000));
      vi.spyOn(store, "save").mockImplementation(() => {
        throw diskFull();
      });
      await expect(store.getAccessToken()).resolves.toBe("at-2");
    });

    it("a later process, with only the spent token on disk, gets a sign-in hint", async () => {
      const dir = tempDir();
      const store = new TokenStore({ dir, refreshGrant: rotating().refreshGrant });
      store.save(tokens(30_000));
      vi.spyOn(store, "save").mockImplementation(() => {
        throw diskFull();
      });
      await store.getAccessToken();
      const later = new TokenStore({
        dir,
        loginHint: "Call acme_login.",
        refreshGrant: async () => {
          throw new Error("invalid_grant");
        },
      });
      const err = await later.getAccessToken().then(
        () => new AuthRequiredError("resolved"),
        (e: unknown) => e as AuthRequiredError,
      );
      expect(err).toBeInstanceOf(AuthRequiredError);
      expect(err.hint).toBe("Call acme_login.");
    });

    it("under the lock, another process does not spend the old refresh token while the save fails", async () => {
      const dir = tempDir();
      const first = rotating();
      const a = new TokenStore({
        dir,
        refreshGrant: first.refreshGrant,
        crossProcessLock: { pollMs: 5 },
      });
      a.save(tokens(30_000));
      const real = a.save.bind(a);
      const save = vi.spyOn(a, "save").mockImplementation(() => {
        throw diskFull();
      });
      await expect(a.getAccessToken()).resolves.toBe("at-2");

      // Process B shares the directory. It sees the spent rt-1 on disk and
      // must not refresh with it while A holds the unsaved rt-2.
      const second = vi.fn(async () => ({
        access_token: "at-b",
        refresh_token: "rt-b",
        expires_in: 3600,
      }));
      const b = new TokenStore({
        dir,
        refreshGrant: second,
        crossProcessLock: { pollMs: 5, timeoutMs: 300 },
      });
      await expect(b.getAccessToken()).rejects.toThrow(/waiting for another process/);
      expect(second).not.toHaveBeenCalled();

      // A's disk recovers; its next call saves and lets go of the lock.
      save.mockImplementation(real);
      await expect(a.getAccessToken()).resolves.toBe("at-2");
      const c = new TokenStore({
        dir,
        refreshGrant: second,
        crossProcessLock: { pollMs: 5, timeoutMs: 300 },
      });
      await expect(c.getAccessToken()).resolves.toBe("at-2");
      expect(second).not.toHaveBeenCalled();
    });

    // "keeps a grant that arrives just after the request's timeout
    // fired" answered at exactly timeout + grace on real timers, so it raced
    // the store's own give-up and failed now and then on Node 20. Both sides
    // of that boundary are tested deterministically, with fake timers, in
    // test/token-store-late-grant.test.ts.
  });

  it("clear() removes the grant and the next call demands login", async () => {
    const dir = tempDir();
    const store = new TokenStore({ dir, refreshGrant: async () => ({}) });
    store.save(tokens(3_600_000));
    store.clear();
    await expect(store.getAccessToken()).rejects.toThrow(AuthRequiredError);
  });
});
