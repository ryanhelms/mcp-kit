import { describe, expect, it } from "vitest";
import {
  applyBudget,
  BUDGET_BYTES,
  BUDGET_LIMIT,
  budgetOf,
  clampBudget,
  MAX_BUDGET_BYTES,
} from "../src/compaction/budget.js";
import { projectEnvelope, projectRow } from "../src/compaction/project.js";
import {
  nextOffsetCursor,
  nextVendorCursor,
  offsetFromCursor,
  pageFromCursor,
} from "../src/compaction/cursor.js";
import {
  isEnvelope,
  itemEnvelope,
  listEnvelope,
  type Envelope,
} from "../src/compaction/envelope.js";
import { compactDetail, compactUnknown, DETAIL_BUDGET_BYTES } from "../src/compaction/generic.js";
import { truncateText } from "../src/compaction/shape.js";

describe("envelope", () => {
  it("list and item envelopes carry the contract fields", () => {
    const list = listEnvelope([1, 2], { total: 10, nextCursor: "2", hint: "h" });
    expect(list).toEqual({
      data: [1, 2],
      count: 2,
      total: 10,
      nextCursor: "2",
      hint: "h",
      truncated: false,
    });
    expect(isEnvelope(list)).toBe(true);
    expect(itemEnvelope({ a: 1 }).truncated).toBe(false);
  });
});

describe("applyBudget (binary search)", () => {
  function bigList(n: number): Envelope {
    return listEnvelope(Array.from({ length: n }, (_, i) => ({ i, pad: "x".repeat(100) })));
  }

  it("passes small results untouched", () => {
    const env = bigList(3);
    expect(applyBudget(env)).toBe(env);
  });

  it("drops tail items until the envelope fits, marking truncated", () => {
    const out = applyBudget(bigList(500)) as Envelope & { count: number };
    expect(out.truncated).toBe(true);
    expect(out.count).toBeLessThan(500);
    expect(out.count).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(BUDGET_BYTES);
    // Never invents a total for a page.
    expect(out.total).toBeUndefined();
  });

  it("a first item alone over budget yields count 0 and the narrow hint", () => {
    const out = applyBudget(listEnvelope([{ huge: "y".repeat(20_000) }])) as Envelope & {
      count: number;
    };
    expect(out.count).toBe(0);
    expect(out.hint).toMatch(/single record/);
  });

  it("keeps an oversized detail object intact but bounds the attachments", () => {
    const env = itemEnvelope({ huge: "y".repeat(20_000) }) as Envelope & Record<string, unknown>;
    env.unknown_extra = { blob: "z".repeat(10_000) };
    const out = applyBudget(env) as Record<string, unknown>;
    expect((out.data as { huge: string }).huge.length).toBe(20_000); // data untouched
    expect(String(out.unknown_extra)).toMatch(/omitted/);
  });

  it("promote_hint is a known key and survives even when over the extras cap", () => {
    const env = listEnvelope(
      Array.from({ length: 300 }, (_, i) => ({ i, pad: "x".repeat(60) })),
    ) as Envelope & {
      promote_hint?: unknown;
    };
    env.promote_hint = { skeleton: "s".repeat(5_000) };
    const out = applyBudget(env) as { promote_hint?: unknown };
    expect(typeof out.promote_hint).toBe("object"); // not replaced by an omission marker
  });
});

describe("compactUnknown", () => {
  it("JSON:API lists flatten resources and surface links.next as a page cursor", () => {
    const out = compactUnknown(
      {
        jsonapi: {},
        data: [
          {
            id: "1",
            type: "folder",
            attributes: { displayName: "A" },
            relationships: { parent: { data: { id: "p1" } } },
          },
        ],
        links: { next: { href: "u" } },
      },
      { page: 0 },
    );
    expect(out.nextCursor).toBe("1");
    expect((out.data as Record<string, unknown>[])[0]).toMatchObject({
      id: "1",
      displayName: "A",
      parentId: "p1",
    });
  });

  it("offset pages read results/pagination into total + nextCursor", () => {
    const out = compactUnknown({
      results: [{ id: 1 }],
      pagination: { limit: 1, offset: 0, totalResults: 3 },
    });
    expect(out.total).toBe(3);
    expect(out.nextCursor).toBe("1");
  });

  it("an offset page keeps its exact envelope (must not change it)", () => {
    const out = compactUnknown({
      results: [{ id: 1 }],
      pagination: { limit: 1, offset: 0, totalResults: 3 },
    });
    expect(JSON.stringify(out)).toBe(
      JSON.stringify({ data: [{ id: 1 }], count: 1, truncated: false, total: 3, nextCursor: "1" }),
    );
  });

  it("a `results` page with no paging fields stays a plain list", () => {
    const out = compactUnknown({ results: [{ id: 1 }] });
    expect(JSON.stringify(out)).toBe(
      JSON.stringify({ data: [{ id: 1 }], count: 1, truncated: false }),
    );
  });

  it("a cursor page maps next_cursor to nextCursor while has_more is true", () => {
    const out = compactUnknown({
      object: "list",
      results: [{ object: "page", id: "p1" }],
      next_cursor: "abc",
      has_more: true,
    });
    expect(out.data).toEqual([{ object: "page", id: "p1" }]);
    expect(out.count).toBe(1);
    expect(out.nextCursor).toBe("abc");
    expect(out.total).toBeUndefined();
    expect(out.hint).toBeUndefined();
  });

  it("a cursor page with has_more false has no cursor, even if next_cursor is set", () => {
    const last = compactUnknown({
      object: "list",
      results: [],
      next_cursor: null,
      has_more: false,
    });
    expect(last.nextCursor).toBeUndefined();
    expect(last.count).toBe(0);
    expect(last.hint).toBeUndefined();
    const stale = compactUnknown({ results: [{ id: 1 }], next_cursor: "zzz", has_more: false });
    expect(stale.nextCursor).toBeUndefined();
  });

  it("a cursor page that says has_more but gives no cursor says so rather than dropping it", () => {
    const out = compactUnknown({ results: [{ id: 1 }], next_cursor: null, has_more: true });
    expect(out.nextCursor).toBeUndefined();
    expect(out.hint).toMatch(/more pages exist upstream/i);
  });

  it("a forms-style page keyed `data` with pagination still becomes a list", () => {
    const out = compactUnknown({
      data: [{ id: 1 }],
      pagination: { limit: 1, offset: 0, totalResults: 2 },
    });
    expect(out.count).toBe(1);
    expect(out.nextCursor).toBe("1");
  });

  it("upstream warnings surface as a hint even on a non-empty list", () => {
    const out = compactUnknown({
      jsonapi: {},
      data: [{ id: "1", type: "x", attributes: {} }],
      meta: { warnings: [{ ErrorCode: "E1", Detail: "partial" }] },
    });
    expect(out.hint).toMatch(/Partial result/);
  });

  it("a bare array is one page — no invented total", () => {
    const out = compactUnknown([{ a: 1 }]);
    expect(out.count).toBe(1);
    expect(out.total).toBeUndefined();
  });

  it("truncateText marks truncation and names the full-text tool", () => {
    expect(truncateText("x".repeat(600), "acme_get")).toMatch(/truncated — full text via acme_get/);
    expect(truncateText(null)).toBeNull();
  });
});

describe("cursors", () => {
  it("offset and page cursors parse defensively", () => {
    expect(offsetFromCursor(undefined)).toBe(0);
    expect(offsetFromCursor("25")).toBe(25);
    expect(offsetFromCursor("junk")).toBe(0);
    expect(nextOffsetCursor(0, 25, 100)).toBe("25");
    expect(nextOffsetCursor(75, 25, 100)).toBeUndefined();
    expect(pageFromCursor("2")).toBe(2);
  });

  it("vendor cursors pass through only while the vendor says there is more", () => {
    expect(nextVendorCursor("abc", true)).toBe("abc");
    expect(nextVendorCursor("abc", undefined)).toBe("abc");
    expect(nextVendorCursor("abc", false)).toBeUndefined();
    expect(nextVendorCursor(null, true)).toBeUndefined();
    expect(nextVendorCursor("", true)).toBeUndefined();
    expect(nextVendorCursor(42, true)).toBeUndefined();
  });
});

describe("compactDetail (detail reads)", () => {
  const LONG = "Grid at level 2 conflicts with the HVAC main run near C/4. ".repeat(60).trim();
  const REPLY = "Reroute the main above the beam per ASI 4, sheet M-201. ".repeat(20).trim();

  const record = {
    id: "rfi-0001",
    title: "Duct clash at Level 2",
    question: LONG,
    responses: [
      {
        id: "resp-1",
        text: REPLY,
        createdBy: { id: "USR002", name: "Sam Okafor", attachments: [{ id: "a1", name: "M-201" }] },
      },
    ],
  };

  it("keeps a 3,000-character description whole where compactUnknown cuts it", () => {
    expect(LONG.length).toBeGreaterThanOrEqual(3000);
    const detail = compactDetail(record) as Envelope & { data: { question: string } };
    expect(detail.data.question).toBe(LONG);
    expect(detail.truncated).toBe(false);
    const compacted = compactUnknown(record) as Envelope & { data: { question: string } };
    expect(compacted.data.question.length).toBeLessThan(LONG.length);
  });

  it("keeps nested replies and their authors (depth the list shape collapses)", () => {
    const detail = compactDetail(record) as Envelope & {
      data: { responses: { text: string; createdBy: { name: string } }[] };
    };
    expect(detail.data.responses[0]?.text).toBe(REPLY);
    expect(detail.data.responses[0]?.createdBy.name).toBe("Sam Okafor");
  });

  it("cuts text in steps and marks truncated when a record exceeds the 32 KB budget", () => {
    const huge = { id: "x", notes: "n".repeat(200_000) };
    const env = compactDetail(huge);
    expect(env.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(env), "utf8")).toBeLessThanOrEqual(DETAIL_BUDGET_BYTES);
    expect(env.hint).toContain("detail budget");
  });

  it("gives a page of rows the list shape even under detail", () => {
    const page = { pagination: { limit: 20, offset: 0, totalResults: 1 }, results: [record] };
    const env = compactDetail(page);
    expect(Array.isArray(env.data)).toBe(true);
    expect(env.truncated).toBe(false);
  });
});

describe("applyBudget limit", () => {
  const rows = (n: number) =>
    listEnvelope(Array.from({ length: n }, (_, i) => ({ i, pad: "x".repeat(100) })));

  it("a larger limit keeps rows the 8 KB default drops", () => {
    const small = applyBudget(rows(300)) as Envelope & { count: number };
    const large = applyBudget(rows(300), 64 * 1024) as Envelope & { count: number };
    expect(small.truncated).toBe(true);
    expect(large.truncated).toBe(false);
    expect(large.count).toBe(300);
  });

  it("a smaller limit cuts below the default", () => {
    const out = applyBudget(rows(50), 2048) as Envelope & { count: number };
    expect(out.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(2048);
  });

  it("clampBudget bounds a request to [1 KB, 64 KB]; budgetOf reads the envelope's symbol", () => {
    expect(clampBudget(undefined)).toBe(BUDGET_BYTES);
    expect(clampBudget(10 * 1024 * 1024)).toBe(MAX_BUDGET_BYTES);
    expect(clampBudget(1)).toBe(1024);
    const env = { ...rows(1), [BUDGET_LIMIT]: 1_000_000 };
    expect(budgetOf(env)).toBe(MAX_BUDGET_BYTES);
    expect(budgetOf(rows(1))).toBe(BUDGET_BYTES);
    expect(JSON.stringify(env)).not.toContain("1000000");
  });
});

describe("projectRow", () => {
  const row = {
    id: 1,
    status: "open",
    assignee: { id: 7, name: "Pat", email: "p@x" },
    assignees: [
      { id: 1, name: "A", email: "a@x" },
      { id: 2, name: "B", email: "b@x" },
    ],
    question: "long",
  };

  it("keeps top-level and nested dot-paths, dropping the rest", () => {
    expect(projectRow(row, ["id", "status", "assignee.name"])).toEqual({
      id: 1,
      status: "open",
      assignee: { name: "Pat" },
    });
  });

  it("projects through arrays element by element", () => {
    expect(projectRow(row, ["assignees.name"])).toEqual({
      assignees: [{ name: "A" }, { name: "B" }],
    });
  });

  it("merges sibling paths and lets a whole key win over its sub-path", () => {
    expect(projectRow(row, ["assignee.name", "assignee.id"])).toEqual({
      assignee: { name: "Pat", id: 7 },
    });
    expect(projectRow(row, ["assignee", "assignee.name"])).toEqual({ assignee: row.assignee });
  });

  it("omits missing paths rather than writing null", () => {
    expect(projectRow(row, ["nope", "status.deeper", "id"])).toEqual({ id: 1 });
  });

  it("projectEnvelope maps list rows and a detail record", () => {
    expect(projectEnvelope(listEnvelope([row, row]), ["id"]).data).toEqual([{ id: 1 }, { id: 1 }]);
    expect(projectEnvelope(itemEnvelope(row), ["status"]).data).toEqual({ status: "open" });
  });
});
