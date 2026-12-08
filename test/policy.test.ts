import { describe, expect, it, vi } from "vitest";
import { fetchWithPolicy, KitHttpError } from "../src/client/policy.js";
import { xRateLimitReader } from "../src/client/rate-limit.js";

function res(status: number, headers: Record<string, string> = {}, body = "{}"): Response {
  return new Response(body, { status, headers });
}

const noSleep = () => Promise.resolve();

describe("fetchWithPolicy", () => {
  it("returns the first ok response untouched", async () => {
    const fetchImpl = vi.fn(async () => res(200, {}, '{"ok":true}'));
    const out = await fetchWithPolicy({ url: "https://v.example/x" }, { fetchImpl });
    expect(out.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("retries 502/503/504 with backoff then returns the eventual answer", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(res(503))
      .mockResolvedValueOnce(res(502))
      .mockResolvedValueOnce(res(200));
    const out = await fetchWithPolicy(
      { url: "https://v.example/x" },
      { fetchImpl, sleep: noSleep },
    );
    expect(out.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("gives up after maxRetries and returns the failing response for the vendor to map", async () => {
    const fetchImpl = vi.fn(async () => res(503));
    const out = await fetchWithPolicy(
      { url: "https://v.example/x" },
      { fetchImpl, sleep: noSleep, maxRetries: 2 },
    );
    expect(out.status).toBe(503);
    expect(fetchImpl).toHaveBeenCalledTimes(3); // initial + 2 retries
  });

  // An uncapped Retry-After must fail fast, never be slept.
  it("fails fast on a Retry-After beyond the cap instead of holding the call open", async () => {
    const fetchImpl = vi.fn(async () => res(429, { "Retry-After": "7200" }));
    const sleep = vi.fn(noSleep);
    await expect(
      fetchWithPolicy({ url: "https://v.example/x" }, { fetchImpl, sleep }),
    ).rejects.toMatchObject({ kind: "retry-after-too-long", status: 429 });
    expect(sleep).not.toHaveBeenCalled();
  });

  it("honours a Retry-After inside the cap", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(res(429, { "Retry-After": "1" }))
      .mockResolvedValueOnce(res(200));
    const sleep = vi.fn(noSleep);
    const out = await fetchWithPolicy({ url: "https://v.example/x" }, { fetchImpl, sleep });
    expect(out.status).toBe(200);
    expect(sleep).toHaveBeenCalledWith(1000);
  });

  // In bearer mode the caller owns the budget — no in-server
  // 429 retries that burn the client deadline.
  it("with retryRateLimited=false, a 429 throws immediately and sleeps never", async () => {
    const fetchImpl = vi.fn(async () => res(429, { "Retry-After": "1" }));
    const sleep = vi.fn(noSleep);
    await expect(
      fetchWithPolicy(
        { url: "https://v.example/x" },
        { fetchImpl, sleep, retryRateLimited: false },
      ),
    ).rejects.toMatchObject({ kind: "rate-limited", status: 429 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("with retryRateLimited=false, 503 still retries", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(res(503)).mockResolvedValueOnce(res(200));
    const out = await fetchWithPolicy(
      { url: "https://v.example/x" },
      { fetchImpl, sleep: noSleep, retryRateLimited: false },
    );
    expect(out.status).toBe(200);
  });

  it("throws rate-limited after exhausting 429 retries", async () => {
    const fetchImpl = vi.fn(async () => res(429, { "Retry-After": "1" }));
    await expect(
      fetchWithPolicy({ url: "https://v.example/x" }, { fetchImpl, sleep: noSleep, maxRetries: 1 }),
    ).rejects.toMatchObject({ kind: "rate-limited" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  // A per-attempt deadline enforced with AbortSignal.
  it("aborts an attempt that exceeds timeoutMs and reports a timeout", async () => {
    const fetchImpl: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      });
    await expect(
      fetchWithPolicy({ url: "https://v.example/slow" }, { fetchImpl, timeoutMs: 20 }),
    ).rejects.toMatchObject({ kind: "timeout" });
  });

  it("captures rate-limit headers on every response, including a 429", async () => {
    const seen: unknown[] = [];
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(res(429, { "X-RateLimit-Remaining": "0", "Retry-After": "1" }))
      .mockResolvedValueOnce(res(200, { "X-RateLimit-Remaining": "99" }));
    await fetchWithPolicy(
      { url: "https://v.example/x" },
      {
        fetchImpl,
        sleep: noSleep,
        rateLimitFrom: xRateLimitReader,
        onRateLimit: (rl) => seen.push(rl),
      },
    );
    expect(seen).toEqual([{ remaining: 0, retryAfterMs: 1000 }, { remaining: 99 }]);
  });

  it("KitHttpError renders hint via toDisplay", () => {
    const err = new KitHttpError("rate-limited", "msg", 429, "u", "wait");
    expect(err.toDisplay()).toContain("Hint: wait");
  });
});
