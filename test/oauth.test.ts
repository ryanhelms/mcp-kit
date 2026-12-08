import { describe, expect, it, vi } from "vitest";
import { requestOAuthToken } from "../src/auth/oauth.js";
import { McpKitError } from "../src/util/errors.js";

describe("requestOAuthToken", () => {
  it("confidential clients authenticate with HTTP Basic; client_id stays out of the body", async () => {
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toMatch(/^Basic /);
      expect(String(init?.body)).not.toContain("client_id");
      return new Response(JSON.stringify({ access_token: "a", expires_in: 3600 }));
    });
    await requestOAuthToken(
      "https://v.example/token",
      { grant_type: "refresh_token", refresh_token: "r" },
      "cid",
      "secret",
      fetchImpl as unknown as typeof fetch,
    );
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("public (PKCE) clients pass client_id in the body, no Basic header", async () => {
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBeUndefined();
      expect(String(init?.body)).toContain("client_id=cid");
      return new Response(JSON.stringify({ access_token: "a", expires_in: 3600 }));
    });
    await requestOAuthToken(
      "https://v.example/token",
      { grant_type: "authorization_code" },
      "cid",
      undefined,
      fetchImpl as unknown as typeof fetch,
    );
  });

  it("redacts the error body down to error/error_description, never echoing params", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: "invalid_grant",
            error_description: "expired",
            echoed_refresh_token: "SECRET",
          }),
          { status: 400 },
        ),
    );
    await expect(
      requestOAuthToken(
        "https://v.example/token",
        {},
        "cid",
        "s",
        fetchImpl as unknown as typeof fetch,
        "Acme",
      ),
    ).rejects.toThrow(/Acme token endpoint rejected the request \(invalid_grant: expired\)/);
    await expect(
      requestOAuthToken(
        "https://v.example/token",
        {},
        "cid",
        "s",
        fetchImpl as unknown as typeof fetch,
      ),
    ).rejects.toThrow(McpKitError);
  });

  it("keeps the status line for a non-JSON error body", async () => {
    const fetchImpl = vi.fn(async () => new Response("<html>maintenance</html>", { status: 503 }));
    await expect(
      requestOAuthToken(
        "https://v.example/token",
        {},
        "cid",
        "s",
        fetchImpl as unknown as typeof fetch,
      ),
    ).rejects.toThrow(/HTTP 503/);
  });

  describe("client authentication in the body", () => {
    const capture = () => {
      const seen: { headers: Record<string, string>; body: unknown }[] = [];
      const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
        seen.push({ headers: init?.headers as Record<string, string>, body: init?.body });
        return new Response(JSON.stringify({ access_token: "a", expires_in: 60 }));
      });
      return { seen, fetchImpl: fetchImpl as unknown as typeof fetch };
    };

    it("sends Atlassian's JSON body: client_id and client_secret beside the grant, no Basic header", async () => {
      const { seen, fetchImpl } = capture();
      await requestOAuthToken(
        "https://auth.atlassian.com/oauth/token",
        { grant_type: "refresh_token", refresh_token: "r" },
        "cid",
        "the-secret",
        fetchImpl,
        "Atlassian",
        { body: "json", clientAuth: "body" },
      );
      expect(seen[0]!.headers.Authorization).toBeUndefined();
      expect(seen[0]!.headers["Content-Type"]).toBe("application/json");
      expect(JSON.parse(String(seen[0]!.body))).toEqual({
        grant_type: "refresh_token",
        refresh_token: "r",
        client_id: "cid",
        client_secret: "the-secret",
      });
    });

    it("sends the secret in a form body too, and no header carries it", async () => {
      const { seen, fetchImpl } = capture();
      await requestOAuthToken(
        "https://v.example/token",
        { grant_type: "x" },
        "cid",
        "the-secret",
        fetchImpl,
        undefined,
        { clientAuth: "body" },
      );
      const body = seen[0]!.body as URLSearchParams;
      expect(body.get("client_id")).toBe("cid");
      expect(body.get("client_secret")).toBe("the-secret");
      expect(JSON.stringify(seen[0]!.headers)).not.toContain("the-secret");
      expect(seen[0]!.headers.Authorization).toBeUndefined();
    });

    it("never echoes the secret in an error, even when the vendor reflects it", async () => {
      const fetchImpl = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: "invalid_client",
              error_description: "client_secret the-secret is wrong",
            }),
            { status: 401 },
          ),
      );
      const err = await requestOAuthToken(
        "https://v.example/token",
        { grant_type: "x" },
        "cid",
        "the-secret",
        fetchImpl as unknown as typeof fetch,
        "Atlassian",
        { body: "json", clientAuth: "body" },
      ).then(
        () => new Error("resolved"),
        (e: unknown) => e as McpKitError,
      );
      expect(err).toBeInstanceOf(McpKitError);
      expect(err.message).toMatch(/invalid_client/);
      expect(`${err.message} ${(err as McpKitError).hint ?? ""}`).not.toContain("the-secret");
    });

    it("a public client with body auth sends client_id only", async () => {
      const { seen, fetchImpl } = capture();
      await requestOAuthToken(
        "https://v.example/token",
        { grant_type: "x" },
        "cid",
        undefined,
        fetchImpl,
        undefined,
        { body: "json", clientAuth: "body" },
      );
      expect(JSON.parse(String(seen[0]!.body))).toEqual({ grant_type: "x", client_id: "cid" });
    });

    it("the default stays HTTP Basic", async () => {
      const { seen, fetchImpl } = capture();
      await requestOAuthToken(
        "https://v.example/token",
        { grant_type: "x" },
        "cid",
        "s",
        fetchImpl,
      );
      await requestOAuthToken(
        "https://v.example/token",
        { grant_type: "x" },
        "cid",
        "s",
        fetchImpl,
        undefined,
        { clientAuth: "basic", body: "json" },
      );
      for (const call of seen) {
        expect(call.headers.Authorization).toMatch(/^Basic /);
        expect(String(call.body)).not.toContain("client_secret");
      }
    });
  });

  describe("a cancel after the vendor answered", () => {
    it("still reads the grant: the vendor has already rotated the refresh token", async () => {
      const stop = new AbortController();
      const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
        const signal = init?.signal;
        // A body that arrives late, and dies if the request's signal aborts.
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const fail = () => controller.error(signal!.reason);
            if (signal?.aborted) return fail();
            signal?.addEventListener("abort", fail, { once: true });
            setTimeout(() => {
              signal?.removeEventListener("abort", fail);
              try {
                controller.enqueue(
                  new TextEncoder().encode('{"access_token":"a","refresh_token":"r2"}'),
                );
                controller.close();
              } catch {
                // already errored
              }
            }, 40);
          },
        });
        return new Response(stream, { status: 200 });
      }) as typeof fetch;
      const pending = requestOAuthToken(
        "https://v.example/token",
        { grant_type: "refresh_token", refresh_token: "r1" },
        "cid",
        "s",
        fetchImpl,
        undefined,
        { signal: stop.signal },
      );
      await new Promise((r) => setTimeout(r, 10));
      stop.abort(new Error("the token request timed out"));
      await expect(pending).resolves.toMatchObject({ refresh_token: "r2" });
    });

    it("an abort before the vendor answers still stops the request", async () => {
      const stop = new AbortController();
      const fetchImpl = ((_u: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), {
            once: true,
          });
        })) as typeof fetch;
      const pending = requestOAuthToken("https://v.example/token", {}, "cid", "s", fetchImpl, "X", {
        signal: stop.signal,
      });
      stop.abort(new Error("stopped"));
      await expect(pending).rejects.toThrow(/stopped/);
    });
  });

  describe("JSON body", () => {
    it("sends a JSON body and keeps HTTP Basic for a confidential client", async () => {
      const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
        const headers = init?.headers as Record<string, string>;
        expect(headers["Content-Type"]).toBe("application/json");
        expect(headers.Authorization).toBe("Basic " + Buffer.from("cid:secret").toString("base64"));
        expect(JSON.parse(String(init?.body))).toEqual({
          grant_type: "authorization_code",
          code: "c",
        });
        // Notion returns no expires_in.
        return new Response(JSON.stringify({ access_token: "a", refresh_token: "r2" }));
      });
      const grant = await requestOAuthToken(
        "https://v.example/token",
        { grant_type: "authorization_code", code: "c" },
        "cid",
        "secret",
        fetchImpl as unknown as typeof fetch,
        "Notion",
        { body: "json" },
      );
      expect(grant.expires_in).toBeUndefined();
      expect(grant.refresh_token).toBe("r2");
    });

    it("puts client_id in the JSON body for a public client", async () => {
      const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
        const headers = init?.headers as Record<string, string>;
        expect(headers.Authorization).toBeUndefined();
        expect(JSON.parse(String(init?.body))).toEqual({ grant_type: "x", client_id: "cid" });
        return new Response(JSON.stringify({ access_token: "a", expires_in: 60 }));
      });
      await requestOAuthToken(
        "https://v.example/token",
        { grant_type: "x" },
        "cid",
        undefined,
        fetchImpl as unknown as typeof fetch,
        undefined,
        { body: "json" },
      );
      expect(fetchImpl).toHaveBeenCalledOnce();
    });

    it("stays form-encoded when the option says form or is absent", async () => {
      const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
        const headers = init?.headers as Record<string, string>;
        expect(headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
        expect(init?.body).toBeInstanceOf(URLSearchParams);
        return new Response(JSON.stringify({ access_token: "a", expires_in: 60 }));
      });
      await requestOAuthToken(
        "https://v.example/token",
        { grant_type: "x" },
        "cid",
        "s",
        fetchImpl as unknown as typeof fetch,
        undefined,
        { body: "form" },
      );
      await requestOAuthToken(
        "https://v.example/token",
        { grant_type: "x" },
        "cid",
        "s",
        fetchImpl as unknown as typeof fetch,
      );
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });
  });
});
