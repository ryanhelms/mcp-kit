// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { connectView, type ConnectedView } from "../src/view/index.js";
import {
  ViewProgress,
  ViewProvider,
  ViewSkeleton,
  useProgressivePages,
  useToolResult,
} from "../src/view/react.js";
import { checkPendingSkeleton, linkedFakeHost, type FakeHostTool } from "../src/testing/host.js";

/*
 * The React half: a view page draws ViewSkeleton while the host
 * holds its result, and reads the rest of its rows with useProgressivePages,
 * rendered in jsdom against the fake host. Each test was watched red: see the PR.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: { root: Root; view: ConnectedView; el: HTMLElement }[] = [];
afterEach(async () => {
  for (const { root, view, el } of mounted.splice(0)) {
    act(() => root.unmount());
    el.remove();
    await view.close();
  }
});

const TOOLS: FakeHostTool[] = [
  {
    name: "acme_view_fetch",
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ["app"] } },
  },
];

async function mount(children: ReactNode, handlers = {}) {
  const { host, viewTransport } = linkedFakeHost({ tools: TOOLS, handlers });
  const view = connectView({
    name: "t",
    version: "1",
    prefix: "acme",
    view: "acme_board",
    transport: viewTransport,
    autoResize: false,
  });
  await Promise.all([view.ready, host.initialized]);
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  mounted.push({ root, view, el });
  await act(async () => {
    root.render(createElement(ViewProvider, { view }, children));
  });
  return { host, view, el };
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
  });
}

interface Row {
  id: string;
}

function board(rows: Row[], extra: Record<string, unknown> = {}): CallToolResult {
  return {
    content: [{ type: "text", text: `${rows.length} rows.` }],
    structuredContent: { rows, ...extra },
  };
}

/** A page with a skeleton path: it draws ViewSkeleton until the result arrives. */
function SkeletonPage() {
  const result = useToolResult();
  if (result.phase === "waiting" || result.phase === "pending") {
    return createElement(ViewSkeleton, { shape: "table", rows: 4, label: "Loading issues" });
  }
  const rows = ((result.data as { rows?: Row[] } | undefined)?.rows ?? []) as Row[];
  return createElement("ul", null, ...rows.map((r) => createElement("li", { key: r.id }, r.id)));
}

/** A page without one: it draws nothing until the result arrives. */
function BlankPage() {
  const result = useToolResult();
  if (result.phase !== "ready") return null;
  return createElement("p", null, result.summary);
}

/** A table read progressively: rows, skeleton rows for the next page, and the bar. */
function ProgressivePage() {
  const read = useProgressivePages<Row>({
    request: { endpoint_id: "issues.list", args: { offset: "0" } },
    firstPage: (result) => {
      const data = result.data as { rows: Row[]; total?: number; next?: string };
      return { rows: data.rows, total: data.total, upstreamNextCursor: data.next };
    },
    nextArgs: (offset, args) => ({ ...args, offset }),
  });
  if (read.status === "waiting") return createElement(ViewSkeleton, { shape: "table" });
  return createElement(
    "section",
    { "data-status": read.status },
    read.status === "reading"
      ? createElement(ViewProgress, { done: read.done, total: read.total, label: "Reading issues" })
      : null,
    createElement("ul", null, ...read.rows.map((r) => createElement("li", { key: r.id }, r.id))),
    read.pendingRows > 0
      ? createElement(ViewSkeleton, { shape: "table", rows: read.pendingRows, header: false })
      : null,
    read.status === "failed"
      ? createElement(
          "p",
          { role: "alert" },
          read.error,
          createElement("button", { onClick: () => void read.retry() }, "Try again"),
        )
      : null,
  );
}

describe("ViewSkeleton while the host holds the result", () => {
  it("is on screen while pending and passes the invariant, then gives way to the rows", async () => {
    const { host, el } = await mount(createElement(SkeletonPage));
    const held = await host.holdResult({ project_id: "p1" });
    await flush();
    const skeleton = el.querySelector('[data-view-skeleton="table"]');
    expect(skeleton).not.toBeNull();
    expect(skeleton?.getAttribute("aria-label")).toBe("Loading issues");
    expect(checkPendingSkeleton(el, "acme_board")).toEqual({ ok: true, violations: [] });
    await act(() => held.release(board([{ id: "a" }, { id: "b" }])));
    await flush();
    expect(el.querySelector("[data-view-skeleton]")).toBeNull();
    expect(el.querySelectorAll("li")).toHaveLength(2);
  });

  it("the invariant fails a view with no skeleton path", async () => {
    const { host, el } = await mount(createElement(BlankPage));
    await host.holdResult({ project_id: "p1" });
    await flush();
    const result = checkPendingSkeleton(el, "acme_blank");
    expect(result.ok).toBe(false);
    expect(result.violations).toEqual([
      expect.objectContaining({ rule: "pending-skeleton", subject: "acme_blank" }),
    ]);
  });

  it("a failed call shows the failed state, not a skeleton", async () => {
    const { host, el } = await mount(createElement(ProgressivePage));
    const held = await host.holdResult({});
    await flush();
    expect(el.querySelector("[data-view-skeleton]")).not.toBeNull();
    await act(() => held.fail("Acme said 403."));
    await flush();
    expect(el.querySelector("[data-view-skeleton]")).toBeNull();
    expect(el.querySelector("section")?.dataset.status).toBe("failed");
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("Acme said 403.");
  });
});

describe("useProgressivePages", () => {
  /** acme_view_fetch over 7 rows, 2 a page after the first, held so each page can be watched. */
  function page(offset: number): CallToolResult {
    const rows = Array.from({ length: Math.min(2, 7 - offset) }, (_, i) => ({
      id: String(offset + i),
    }));
    const next = offset + 2 < 7 ? String(offset + 2) : undefined;
    return {
      content: [{ type: "text", text: "rows" }],
      structuredContent: {
        endpoint_id: "issues.list",
        data: rows,
        truncated: false,
        total: 7,
        ...(next ? { upstreamNextCursor: next } : {}),
      },
    };
  }

  it("appends rows as pages land, with real progress and skeleton rows for the rest, and stops at the end", async () => {
    const answered: string[] = [];
    let release: (() => void) | undefined;
    const { host, el } = await mount(createElement(ProgressivePage), {
      acme_view_fetch: (args: Record<string, unknown>) =>
        new Promise<CallToolResult>((resolve) => {
          const offset = Number((args.args as { offset: string }).offset);
          answered.push(String(offset));
          release = () => resolve(page(offset));
        }),
    });
    const held = await host.holdResult({});
    await act(() => held.release(board([{ id: "0" }], { total: 7, next: "1" })));
    await flush();

    const bar = () => el.querySelector('[role="progressbar"]');
    const ids = () => [...el.querySelectorAll("li")].map((li) => li.textContent);
    expect(el.querySelector("section")?.dataset.status).toBe("reading");
    expect(ids()).toEqual(["0"]);
    expect(bar()?.getAttribute("aria-valuenow")).toBe("1");
    expect(bar()?.getAttribute("aria-valuetext")).toBe("Read 1 of 7");
    // Skeleton rows stand in for the next page, under the rows already read.
    expect(
      el.querySelector('[data-view-skeleton="table"]')?.querySelectorAll("[data-view-bone]").length,
    ).toBeGreaterThan(0);

    for (const [expected, done] of [
      [["0", "1", "2"], "3"],
      [["0", "1", "2", "3", "4"], "5"],
    ] as const) {
      await act(async () => release?.());
      await flush();
      expect(ids()).toEqual(expected);
      expect(bar()?.getAttribute("aria-valuenow")).toBe(done);
    }
    await act(async () => release?.());
    await flush();
    expect(ids()).toEqual(["0", "1", "2", "3", "4", "5", "6"]);
    expect(el.querySelector("section")?.dataset.status).toBe("done");
    expect(bar()).toBeNull();
    expect(el.querySelector("[data-view-skeleton]")).toBeNull();
    // One call per page, the vendor's next offset each time, and none after the last.
    expect(answered).toEqual(["1", "3", "5"]);
  });

  it("a failed page shows the failed state with no skeleton rows, and Try again reads it", async () => {
    let fail = true;
    const { host, el } = await mount(createElement(ProgressivePage), {
      acme_view_fetch: async (args: Record<string, unknown>) => {
        const offset = Number((args.args as { offset: string }).offset);
        if (offset === 3 && fail) {
          fail = false;
          return { isError: true, content: [{ type: "text", text: "Acme timed out." }] };
        }
        return page(offset);
      },
    });
    const held = await host.holdResult({});
    await act(() => held.release(board([{ id: "0" }], { total: 7, next: "1" })));
    await flush();
    expect(el.querySelector("section")?.dataset.status).toBe("failed");
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("Acme timed out.");
    expect(el.querySelector("[data-view-skeleton]")).toBeNull();
    expect(el.querySelectorAll("li")).toHaveLength(3);
    await act(async () => el.querySelector("button")?.click());
    await flush();
    expect(el.querySelector("section")?.dataset.status).toBe("done");
    expect(el.querySelectorAll("li")).toHaveLength(7);
  });
});
