import { expect, it, vi } from "vitest";
import { collectPages, originFreshness } from "../src/client/coverage.js";
import { ConnectorFailure } from "../src/client/execution.js";
const budget = () => ({
  maxPages: 3,
  maxItems: 10,
  deadlineMs: 1000,
  signal: new AbortController().signal,
});

it("collects explicit complete pages and preserves validators per page", async () => {
  const fetchPage = vi.fn(async ({ cursor }) =>
    cursor === undefined
      ? {
          items: [1],
          state: "more" as const,
          nextCursor: "next",
          total: 2,
          freshness: { observedAt: 1, etag: '"first"' },
        }
      : {
          items: [2],
          state: "complete" as const,
          total: 2,
          freshness: { observedAt: 2, etag: '"second"' },
        },
  );
  const result = await collectPages(fetchPage, budget());
  expect(result.items).toEqual([1, 2]);
  expect(result.completeness).toEqual({ state: "complete", returned: 2, total: 2 });
  expect(result.pages.map((p) => p.freshness?.etag)).toEqual(['"first"', '"second"']);
});
it("keeps a safe cursor when stopping at a page boundary", async () => {
  const result = await collectPages(
    async () => ({ items: [1], state: "more", nextCursor: "next" }),
    { ...budget(), maxPages: 1 },
  );
  expect(result.completeness).toEqual({
    state: "partial",
    reason: "budget",
    returned: 1,
    nextCursor: "next",
  });
});
it("never advertises a cursor that skips rows dropped from a page", async () => {
  const result = await collectPages(
    async () => ({ items: [1, 2, 3], state: "more", nextCursor: "after-three" }),
    { ...budget(), maxItems: 2 },
  );
  expect(result.items).toEqual([1, 2]);
  expect(result.completeness).toEqual({ state: "truncated", reason: "budget", returned: 2 });
});
it("stops on upstream truncation instead of inferring complete from no cursor", async () => {
  const result = await collectPages(async () => ({ items: [1], state: "truncated" }), budget());
  expect(result.completeness).toMatchObject({ state: "truncated", reason: "upstream-truncation" });
});
it("does not infer completion from missing continuation", async () => {
  const result = await collectPages(async () => ({ items: [], state: "more" }), budget());
  expect(result.completeness).toMatchObject({ state: "partial", reason: "pagination" });
});
it("detects cursor cycles without repeatedly fetching the same page", async () => {
  const fetchPage = vi.fn(async () => ({ items: [1], state: "more" as const, nextCursor: "same" }));
  const result = await collectPages(fetchPage, budget());
  expect(fetchPage).toHaveBeenCalledTimes(2);
  expect(result.completeness).toMatchObject({ state: "partial", reason: "pagination" });
});
it("marks inconsistent totals partial", async () => {
  const result = await collectPages(
    async () => ({ items: [1], total: 4, state: "complete" }),
    budget(),
  );
  expect(result.completeness).toMatchObject({ state: "partial", reason: "pagination", total: 4 });
});
it("reports budget exhaustion after successful pages", async () => {
  let calls = 0;
  const result = await collectPages(async () => {
    if (calls++) throw new ConnectorFailure({ code: "budget-exhausted" });
    return { items: [1], state: "more", nextCursor: "next" };
  }, budget());
  expect(result.completeness).toEqual({
    state: "partial",
    reason: "budget",
    nextCursor: "next",
    returned: 1,
  });
});
it("does not deliver earlier rows after authorization is invalidated", async () => {
  let calls = 0;
  await expect(
    collectPages(async () => {
      if (calls++) throw new ConnectorFailure({ code: "reconnect-required" });
      return { items: [1], state: "more", nextCursor: "next" };
    }, budget()),
  ).rejects.toMatchObject({ message: expect.stringContaining("reconnect-required") });
});
it("bounds a non-cooperative fetch and returns explicit timeout coverage", async () => {
  const result = await collectPages(() => new Promise<never>(() => {}), {
    ...budget(),
    deadlineMs: 5,
  });
  expect(result.completeness).toEqual({ state: "partial", reason: "timeout", returned: 0 });
});
it("does not fetch on cancelled input", async () => {
  const controller = new AbortController();
  controller.abort("private reason");
  const fetchPage = vi.fn();
  await expect(
    collectPages(fetchPage, { ...budget(), signal: controller.signal }),
  ).rejects.toMatchObject({ message: expect.stringContaining("cancelled") });
  expect(fetchPage).not.toHaveBeenCalled();
});
it("exposes origin evidence without making a cache reuse decision", () => {
  expect(
    originFreshness(
      new Headers({
        etag: 'W/"v1"',
        age: "12",
        "cache-control": "private, no-store",
        vary: "Authorization",
      }),
      123,
    ),
  ).toEqual({
    observedAt: 123,
    etag: 'W/"v1"',
    ageSeconds: 12,
    cacheControl: "private, no-store",
    vary: "Authorization",
  });
  expect(originFreshness(new Headers({ age: "bad", etag: "a".repeat(2049) }), 123)).toEqual({
    observedAt: 123,
  });
});
