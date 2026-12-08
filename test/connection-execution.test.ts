import { describe, expect, it, vi } from "vitest";
import { RequestTokenSource, tokenSourceForRequest } from "../src/auth/tokenSource.js";
import { ConnectionExecutionContext } from "../src/contracts/index.js";
import { executeConnectionRequest, responseFailure } from "../src/client/execution.js";
import { fetchWithPolicy } from "../src/client/policy.js";

const metadata = (id: string) => ({
  version: 1,
  requestId: id,
  provider: "test",
  environment: "prod",
  accessPath: { connectionId: id, authorizationRevision: "1" },
});
const context = (id: string, signal = new AbortController().signal) =>
  new ConnectionExecutionContext(metadata(id), new RequestTokenSource(id), signal);
const request = { url: "https://vendor.example/resource" };
const decode = (response: Response) => response.json();
const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

describe("request isolation", () => {
  it("never falls back to operator credentials for missing delegated authorization", async () => {
    const getAccessToken = vi.fn(async () => "operator");
    const operator = {
      getAccessToken,
      describe: () => ({ expiresAt: null, scope: null, origin: "machine-store" as const }),
    };
    await expect(
      tokenSourceForRequest("bearer", undefined, operator).getAccessToken(),
    ).rejects.toThrow("no delegated credential");
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(tokenSourceForRequest("local", undefined, operator)).toBe(operator);
    expect(() => tokenSourceForRequest("bearer", "", operator)).toThrow();
  });

  it("keeps token private and immutable", async () => {
    const source = new RequestTokenSource("secret");
    expect(JSON.stringify(source)).not.toContain("secret");
    expect(() => Object.assign(source, { token: "other" })).toThrow();
    expect(await source.getAccessToken()).toBe("secret");
  });

  it("interleaves two requests without changing either authorization", async () => {
    const a = deferred<Response>();
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (_url, init) => {
      const auth = new Headers(init?.headers).get("authorization")!;
      seen.push(auth);
      return auth === "Bearer a" ? a.promise : new Response('{"account":"b"}');
    }) as typeof fetch;
    const first = executeConnectionRequest(context("a"), request, decode, {
      deadlineMs: 1000,
      fetchImpl,
    });
    const second = executeConnectionRequest(context("b"), request, decode, {
      deadlineMs: 1000,
      fetchImpl,
    });
    expect(await second).toEqual({ account: "b" });
    a.resolve(new Response('{"account":"a"}'));
    expect(await first).toEqual({ account: "a" });
    expect(seen).toEqual(["Bearer a", "Bearer b"]);
  });

  it("snapshots destination and headers before waiting for credentials", async () => {
    const token = deferred<string>();
    const source = {
      getAccessToken: () => token.promise,
      describe: () => ({ expiresAt: null, scope: null, origin: "request" as const }),
    };
    const ctx = new ConnectionExecutionContext(metadata("a"), source, new AbortController().signal);
    const mutableRequest = { ...request, headers: { "x-account": "a" } };
    const fetchImpl = vi.fn(async () => new Response("{}"));
    const result = executeConnectionRequest(ctx, mutableRequest, decode, {
      deadlineMs: 1000,
      fetchImpl,
    });
    mutableRequest.url = "https://other.example/";
    mutableRequest.headers["x-account"] = "b";
    expect(() => Object.assign(ctx, { signal: new AbortController().signal })).toThrow();
    token.resolve("a");
    await result;
    expect(fetchImpl).toHaveBeenCalledWith(
      request.url,
      expect.objectContaining({
        headers: expect.objectContaining({ "x-account": "a", authorization: "Bearer a" }),
      }),
    );
  });

  it("refuses a conflicting caller authorization before fetching", async () => {
    const fetchImpl = vi.fn();
    await expect(
      executeConnectionRequest(
        context("a"),
        { ...request, headers: { Authorization: "Bearer other" } },
        decode,
        { deadlineMs: 1000, fetchImpl },
      ),
    ).rejects.toMatchObject({ message: expect.stringContaining("invalid-request") });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("failure categories", () => {
  it.each([
    [401, "reconnect-required"],
    [403, "forbidden"],
    [404, "not-found"],
    [429, "rate-limited"],
    [503, "unavailable"],
    [400, "invalid-request"],
  ])("maps %i without exposing vendor body", async (status, code) => {
    await expect(
      executeConnectionRequest(context("a"), request, decode, {
        deadlineMs: 1000,
        maxRetries: 0,
        fetchImpl: async () => new Response("secret vendor body", { status: Number(status) }),
      }),
    ).rejects.toMatchObject({ message: `Connector request failed: ${code}.` });
  });
  it("preserves retry-after and allows explicit vendor overrides", () => {
    expect(
      responseFailure(new Response(null, { status: 429, headers: { "retry-after": "2" } })),
    ).toEqual({ code: "rate-limited", retryAfterMs: 2000 });
    expect(
      responseFailure(new Response(null, { status: 403 }), () => ({ code: "reconnect-required" })),
    ).toEqual({ code: "reconnect-required" });
  });
});

describe("cancellation and deadlines", () => {
  it("rejects late success when fetch ignores cancellation", async () => {
    const controller = new AbortController();
    const pending = deferred<Response>();
    const started = deferred<void>();
    const result = executeConnectionRequest(context("a", controller.signal), request, decode, {
      deadlineMs: 1000,
      fetchImpl: async () => {
        started.resolve();
        return pending.promise;
      },
    });
    const rejection = expect(result).rejects.toMatchObject({
      message: expect.stringContaining("cancelled"),
    });
    await started.promise;
    controller.abort("private reason");
    await rejection;
    pending.resolve(new Response("{}"));
  });
  it("cancels credential acquisition without waiting for the source", async () => {
    const controller = new AbortController();
    const started = deferred<void>();
    const source = {
      getAccessToken: () => {
        started.resolve();
        return new Promise<string>(() => {});
      },
      describe: () => ({ expiresAt: null, scope: null, origin: "request" as const }),
    };
    const ctx = new ConnectionExecutionContext(metadata("a"), source, controller.signal);
    const result = ctx.getAccessToken();
    const rejected = expect(result).rejects.toBe("stop");
    await started.promise;
    controller.abort("stop");
    await rejected;
  });
  it("does no credential or network work for an already cancelled call", async () => {
    const controller = new AbortController();
    controller.abort("secret reason");
    const getAccessToken = vi.fn(async () => "secret");
    const fetchImpl = vi.fn();
    const ctx = new ConnectionExecutionContext(
      metadata("a"),
      { getAccessToken, describe: () => ({ expiresAt: null, scope: null, origin: "request" }) },
      controller.signal,
    );
    const error = await executeConnectionRequest(ctx, request, decode, {
      deadlineMs: 1000,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(JSON.stringify(error)).toBe('{"code":"cancelled"}');
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("propagates cancellation to body decoding and rejects its late result", async () => {
    const controller = new AbortController();
    const started = deferred<void>();
    const body = deferred<string>();
    let signal: AbortSignal | undefined;
    const result = executeConnectionRequest(
      context("a", controller.signal),
      request,
      async (_response, provided) => {
        signal = provided;
        started.resolve();
        return body.promise;
      },
      { deadlineMs: 1000, fetchImpl: async () => new Response("{}") },
    );
    const rejected = expect(result).rejects.toMatchObject({
      message: expect.stringContaining("cancelled"),
    });
    await started.promise;
    controller.abort();
    await rejected;
    expect(signal?.aborted).toBe(true);
    body.resolve("late");
  });
  it("bounds token acquisition even when source never answers", async () => {
    const source = {
      getAccessToken: () => new Promise<string>(() => {}),
      describe: () => ({ expiresAt: null, scope: null, origin: "request" as const }),
    };
    const ctx = new ConnectionExecutionContext(metadata("a"), source, new AbortController().signal);
    await expect(
      executeConnectionRequest(ctx, request, decode, { deadlineMs: 10 }),
    ).rejects.toMatchObject({ message: expect.stringContaining("timeout") });
  });
  it("bounds body decoding and prevents delivery after deadline", async () => {
    await expect(
      executeConnectionRequest(context("a"), request, () => new Promise(() => {}), {
        deadlineMs: 10,
        fetchImpl: async () => new Response("{}"),
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining("timeout") });
  });
  it("cancels retry waiting without starting another attempt", async () => {
    const controller = new AbortController();
    const started = deferred<void>();
    const fetchImpl = vi.fn(async () => new Response(null, { status: 503 }));
    const result = fetchWithPolicy(
      { ...request, signal: controller.signal },
      {
        fetchImpl,
        sleep: () => {
          started.resolve();
          return new Promise(() => {});
        },
      },
    );
    const rejection = expect(result).rejects.toBe("cancelled");
    await started.promise;
    controller.abort("cancelled");
    await rejection;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("credential errors map by kind", () => {
  const failing = (error: Error) =>
    new ConnectionExecutionContext(
      metadata("c"),
      {
        getAccessToken: async () => {
          throw error;
        },
        describe: () => ({ expiresAt: null, scope: null, origin: "machine-store" as const }),
      },
      new AbortController().signal,
    );
  const run = (error: Error) =>
    executeConnectionRequest(failing(error), request, decode, { deadlineMs: 1_000 }).then(
      () => null,
      (e: { toJSON?: () => unknown }) => e.toJSON?.(),
    );

  it("a refresh still waiting for the vendor is a retryable outage, not a missing connection", async () => {
    const errors = await import("../src/util/errors.js");
    const Pending = (errors as Record<string, unknown>).TokenRefreshPendingError as
      (new (detail: string) => Error) | undefined;
    expect(Pending).toBeDefined();
    expect(await run(new Pending!("the vendor has not answered yet"))).toEqual({
      code: "unavailable",
      retryAfterMs: 5_000,
    });
  });

  it("a refresh that failed is still a missing connection", async () => {
    const { AuthRequiredError } = await import("../src/util/errors.js");
    expect(await run(new AuthRequiredError("token refresh failed (HTTP 400)"))).toEqual({
      code: "not-connected",
    });
  });
});
