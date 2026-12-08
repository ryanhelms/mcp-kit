import { expect, it, vi } from "vitest";
import { fetchWithPolicy } from "../src/client/policy.js";

it("admits provider and account buckets before every attempt, including retries", async () => {
  const scopes = [
    { kind: "provider" as const, key: "vendor" },
    { kind: "account" as const, key: "grant" },
  ];
  const admitted: number[] = [];
  const fetchImpl = vi.fn(async () => new Response(null, { status: 503 }));
  await expect(
    fetchWithPolicy(
      { url: "https://v.example" },
      {
        fetchImpl,
        sleep: async () => {},
        budgetScopes: scopes,
        beforeAttempt: async (input) => {
          expect(input.scopes).toEqual(scopes);
          expect(Object.isFrozen(input.scopes)).toBe(true);
          admitted.push(input.attempt);
          return input.attempt === 0;
        },
      },
    ),
  ).rejects.toMatchObject({ kind: "budget-exhausted" });
  expect(admitted).toEqual([0, 1]);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it("times out admission without making an upstream call", async () => {
  const fetchImpl = vi.fn();
  await expect(
    fetchWithPolicy(
      { url: "https://v.example" },
      { fetchImpl, timeoutMs: 5, beforeAttempt: () => new Promise(() => {}) },
    ),
  ).rejects.toMatchObject({ kind: "timeout" });
  expect(fetchImpl).not.toHaveBeenCalled();
});

it("rejects unbounded retry configuration and unenforced budget scopes", async () => {
  const fetchImpl = vi.fn();
  await expect(
    fetchWithPolicy({ url: "https://v.example" }, { fetchImpl, maxRetries: Infinity }),
  ).rejects.toThrow("Invalid retry");
  await expect(
    fetchWithPolicy(
      { url: "https://v.example" },
      { fetchImpl, budgetScopes: [{ kind: "provider", key: "vendor" }] },
    ),
  ).rejects.toThrow("require admission");
  expect(fetchImpl).not.toHaveBeenCalled();
});

it("caps generated exponential backoff as well as Retry-After", async () => {
  const waits: number[] = [];
  await fetchWithPolicy(
    { url: "https://v.example" },
    {
      fetchImpl: async () => new Response(null, { status: 503 }),
      maxRetries: 3,
      maxRetryDelayMs: 10,
      sleep: async (ms) => {
        waits.push(ms);
      },
    },
  );
  expect(waits).toEqual([10, 10, 10]);
});
