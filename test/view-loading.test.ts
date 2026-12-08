// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  SKELETON_SHAPES,
  connectView,
  progressText,
  progressTree,
  renderViewProgress,
  renderViewSkeleton,
  skeletonTree,
  treeCss,
  viewState,
  type ConnectedView,
  type FirstPage,
  type ProgressiveOptions,
} from "../src/view/index.js";
import {
  checkPendingSkeleton,
  linkedFakeHost,
  type FakeHostOptions,
  type FakeHostTool,
} from "../src/testing/host.js";
import { findCssAnimation } from "../src/apps/motion.js";

/*
 * The loading state of a view, without React. The tool call's
 * phase, the static skeleton shapes and progress bar, the progressive read
 * through <prefix>_view_fetch, and the pending-skeleton check the fake host's
 * "hold the result" mode exists for. Each test was watched red: see the PR.
 */

const views: ConnectedView[] = [];
const containers: HTMLElement[] = [];
afterEach(async () => {
  for (const v of views.splice(0)) await v.close();
  for (const c of containers.splice(0)) c.remove();
});

const TOOLS: FakeHostTool[] = [
  {
    name: "acme_issue_board",
    _meta: { ui: { resourceUri: "ui://acme/issue_board/v1" } },
  },
  {
    name: "acme_view_fetch",
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ["app"] } },
  },
];

async function setUp(handlers: FakeHostOptions["handlers"] = {}) {
  const { host, viewTransport } = linkedFakeHost({ tools: TOOLS, handlers });
  const view = connectView({
    name: "acme-issue-board",
    version: "1.0.0",
    prefix: "acme",
    view: "acme_issue_board",
    transport: viewTransport,
    autoResize: false,
  });
  views.push(view);
  await Promise.all([view.ready, host.initialized]);
  return { host, view };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
}

function container(): HTMLElement {
  const el = document.createElement("div");
  document.body.append(el);
  containers.push(el);
  return el;
}

const RESULT: CallToolResult = {
  content: [{ type: "text", text: "2 issues." }],
  structuredContent: { rows: [{ id: "1" }, { id: "2" }] },
};

describe("the tool call's phase: waiting, pending, ready, failed", () => {
  it("is waiting with no input, pending with input and no result, then ready", async () => {
    const { host, view } = await setUp();
    expect(view.toolResult.get().phase).toBe("waiting");
    const held = await host.holdResult({ project_id: "p1" });
    await settle();
    expect(view.toolResult.get()).toMatchObject({ phase: "pending", input: { project_id: "p1" } });
    expect(held.held).toBe(true);
    await held.release(RESULT);
    await settle();
    expect(held.held).toBe(false);
    expect(view.toolResult.get().phase).toBe("ready");
  });

  it("keeps status as it was: loading in both waiting and pending, so viewState is unchanged", async () => {
    const { host, view } = await setUp();
    expect(view.toolResult.get().status).toBe("loading");
    await host.holdResult({});
    await settle();
    expect(view.toolResult.get().status).toBe("loading");
    expect(viewState(view.toolResult.get())).toBe("loading");
  });

  it("is ready for an empty result too: status says empty, phase says the call is over", async () => {
    const { host, view } = await setUp();
    const held = await host.holdResult({});
    await held.release({
      content: [{ type: "text", text: "None." }],
      structuredContent: { rows: [] },
    });
    await settle();
    expect(view.toolResult.get()).toMatchObject({ status: "empty", phase: "ready" });
  });

  it("is failed for an error result and for a cancelled call, never pending for ever", async () => {
    const first = await setUp();
    const held = await first.host.holdResult({});
    await held.fail("Acme said 403.");
    await settle();
    expect(first.view.toolResult.get()).toMatchObject({
      phase: "failed",
      status: "failed",
      error: "Acme said 403.",
    });
    const second = await setUp();
    const cancelled = await second.host.holdResult({});
    await cancelled.cancel("The person stopped it.");
    await settle();
    expect(second.view.toolResult.get()).toMatchObject({ phase: "failed", status: "failed" });
  });

  it("input arriving after the result keeps the result's phase", async () => {
    const { host, view } = await setUp();
    await host.sendToolResult(RESULT);
    await host.sendToolInput({ project_id: "p1" });
    await settle();
    expect(view.toolResult.get().phase).toBe("ready");
  });

  it("a held result is sent once", async () => {
    const { host } = await setUp();
    const held = await host.holdResult({});
    await held.release(RESULT);
    await expect(held.release(RESULT)).rejects.toThrow(/already sent/);
  });
});

describe("ViewSkeleton's shapes: static, aria-hidden, announced", () => {
  it("draws every shape as a role=status region with hidden bones", () => {
    for (const shape of SKELETON_SHAPES) {
      const el = renderViewSkeleton(container(), shape, { label: "Loading issues" });
      expect(el.getAttribute("role")).toBe("status");
      expect(el.getAttribute("aria-label")).toBe("Loading issues");
      expect(el.getAttribute("data-view-skeleton")).toBe(shape);
      const bones = [...el.querySelectorAll("[data-view-bone]")];
      expect(bones.length).toBeGreaterThan(0);
      expect(bones.every((b) => b.closest('[aria-hidden="true"]') !== null)).toBe(true);
      expect(el.textContent).toBe("Loading issues");
    }
  });

  it("sizes by rows and columns, and leaves the table header out under real rows", () => {
    const table = skeletonTree("table", { rows: 4, columns: 3 });
    const body = table.children?.[1]?.children ?? [];
    expect(body).toHaveLength(5); // the header and four rows
    expect(skeletonTree("table", { rows: 4, header: false }).children?.[1]?.children).toHaveLength(
      4,
    );
    const el = renderViewSkeleton(container(), "table", { rows: 2, columns: 4, header: false });
    expect(el.querySelectorAll("[data-view-bone]")).toHaveLength(8);
  });

  it("no style in any shape or in the progress bar animates or loops", () => {
    const trees = [
      ...SKELETON_SHAPES.map((shape) => skeletonTree(shape)),
      progressTree({ done: 200, total: 1088 }),
      progressTree({ done: 200 }),
    ];
    const css = trees.flatMap(treeCss);
    expect(css.length).toBeGreaterThan(20);
    expect(css.flatMap((text) => findCssAnimation(text, "style attribute"))).toEqual([]);
    expect(css.some((text) => /transition/.test(text))).toBe(false);
  });

  it("and nothing rendered from them carries animation in its style attribute", () => {
    const host = container();
    for (const shape of SKELETON_SHAPES) host.append(renderViewSkeleton(container(), shape));
    host.append(renderViewProgress(container(), { done: 1, total: 2 }));
    const styles = [...host.querySelectorAll("[style]")].map((e) => e.getAttribute("style") ?? "");
    expect(styles.length).toBeGreaterThan(20);
    // The rendered styles are the tree's: a bone's fill reached the element.
    expect(styles.some((s) => s.includes("var(--skeleton-base"))).toBe(true);
    expect(styles.flatMap((s) => findCssAnimation(s, "style attribute"))).toEqual([]);
  });
});

describe("ViewProgress: real progress, never an indeterminate bar", () => {
  it("says what has been read, with thousands grouped", () => {
    expect(progressText({ done: 200, total: 1088 })).toBe("Read 200 of 1,088");
    expect(progressText({ done: 200 })).toBe("Read 200");
  });

  it("draws a determinate bar only when the total is known", () => {
    const el = renderViewProgress(container(), { done: 200, total: 1088, label: "Reading issues" });
    const bar = el.querySelector('[role="progressbar"]')!;
    expect(bar.getAttribute("aria-valuenow")).toBe("200");
    expect(bar.getAttribute("aria-valuemax")).toBe("1088");
    expect(bar.getAttribute("aria-valuetext")).toBe("Read 200 of 1,088");
    expect(bar.getAttribute("aria-label")).toBe("Reading issues");
    expect(el.querySelector<HTMLElement>("[data-view-progress-fill]")?.style.width).toBe("18.4%");
    expect(el.querySelector('[role="status"]')?.textContent).toBe("Read 200 of 1,088");
    const unknown = renderViewProgress(container(), { done: 200 });
    expect(unknown.querySelector('[role="progressbar"]')).toBeNull();
    expect(unknown.textContent).toBe("Read 200");
  });
});

/** acme_view_fetch over 10 rows, `size` a page, by the vendor's offset. */
function vendorPages(size: number, total = 10, fail?: number) {
  const calls: Record<string, unknown>[] = [];
  const handler = async (args: Record<string, unknown>): Promise<CallToolResult> => {
    calls.push(args);
    const offset = Number((args.args as { offset?: unknown } | undefined)?.offset ?? 0);
    if (offset === fail) {
      return { isError: true, content: [{ type: "text", text: "Acme timed out." }] };
    }
    const rows = Array.from({ length: Math.min(size, total - offset) }, (_, i) => ({
      id: String(offset + i),
    }));
    const next = offset + size < total ? String(offset + size) : undefined;
    return {
      content: [{ type: "text", text: `${rows.length} rows.` }],
      structuredContent: {
        endpoint_id: "issues.list",
        data: rows,
        truncated: false,
        total,
        ...(next ? { upstreamNextCursor: next } : {}),
      },
    };
  };
  return { calls, handler };
}

const FIRST: FirstPage = {
  rows: [{ id: "0" }, { id: "1" }],
  total: 10,
  upstreamNextCursor: "2",
};
const REQUEST = { endpoint_id: "issues.list", args: { project_id: "p1", offset: "0" } };
const NEXT_ARGS: ProgressiveOptions["nextArgs"] = (offset, args) => ({ ...args, offset });

describe("connectView: progressive", () => {
  it("appends each page, reports real progress, and stops at the end", async () => {
    const pages = vendorPages(3);
    const { view } = await setUp({ acme_view_fetch: pages.handler });
    const read = view.progressive(FIRST, REQUEST, { nextArgs: NEXT_ARGS });
    expect(read.store.get()).toMatchObject({ status: "reading", done: 2, total: 10, pages: 1 });
    const seen: number[] = [];
    read.store.subscribe(() => seen.push(read.store.get().done));
    await read.start();
    const end = read.store.get();
    expect(end).toMatchObject({ status: "done", done: 10, total: 10, pages: 4, hasMore: false });
    expect(seen).toEqual([5, 8, 10]);
    expect(end.rows.map((r) => (r as { id: string }).id)).toEqual(
      Array.from({ length: 10 }, (_, i) => String(i)),
    );
    // One page per call, in order, each the vendor's next offset, and no call after the last.
    expect(pages.calls.map((c) => (c.args as { offset: string }).offset)).toEqual(["2", "5", "8"]);
    expect(pages.calls.every((c) => c.view === "acme_issue_board")).toBe(true);
  });

  it("continues a first page the UI budget cut with its kit cursor, then the vendor's pages", async () => {
    const calls: Record<string, unknown>[] = [];
    const { view } = await setUp({
      acme_view_fetch: async (args) => {
        calls.push(args);
        const rest = args.cursor !== undefined;
        return {
          content: [{ type: "text", text: "rows" }],
          structuredContent: rest
            ? {
                endpoint_id: "issues.list",
                data: [{ id: "1" }],
                truncated: false,
                upstreamNextCursor: "2",
              }
            : { endpoint_id: "issues.list", data: [{ id: "2" }], truncated: false },
        };
      },
    });
    const read = view.progressive({ rows: [{ id: "0" }], cursor: "k1" }, REQUEST, {
      nextArgs: NEXT_ARGS,
    });
    await read.start();
    expect(calls[0]).toMatchObject({ cursor: "k1" });
    expect(calls[1]).toMatchObject({ endpoint_id: "issues.list", args: { offset: "2" } });
    expect(read.store.get()).toMatchObject({ status: "done", done: 3, pages: 3 });
    expect(read.store.get().total).toBeUndefined();
  });

  it("a failed page shows failed, keeps the rows read, and retry reads that page again", async () => {
    const pages = vendorPages(3, 10, 5);
    const { view } = await setUp({ acme_view_fetch: pages.handler });
    const read = view.progressive(FIRST, REQUEST, { nextArgs: NEXT_ARGS });
    await read.start();
    expect(read.store.get()).toMatchObject({
      status: "failed",
      done: 5,
      hasMore: true,
      error: "Acme timed out.",
    });
    expect(pages.calls).toHaveLength(2);
    // start() does not step past a failed page: only retry() reads it again.
    await read.start();
    expect(pages.calls).toHaveLength(2);
    expect(read.store.get().status).toBe("failed");
  });

  it("retry reads the failed page, then the rest", async () => {
    let failing = true;
    const pages = vendorPages(3);
    const { view } = await setUp({
      acme_view_fetch: async (args) => {
        const offset = (args.args as { offset?: string }).offset;
        if (offset === "5" && failing) {
          failing = false;
          return { isError: true, content: [{ type: "text", text: "Acme timed out." }] };
        }
        return pages.handler(args);
      },
    });
    const read = view.progressive(FIRST, REQUEST, { nextArgs: NEXT_ARGS });
    await read.start();
    expect(read.store.get().status).toBe("failed");
    await read.retry();
    expect(read.store.get()).toMatchObject({ status: "done", done: 10, pages: 4 });
    expect(read.store.get().error).toBeUndefined();
  });

  it("bounds each page by the app-call deadline: a page that never answers fails", async () => {
    const { host, view } = await setUp();
    host.holdCalls("acme_view_fetch"); // never released
    const read = view.progressive(FIRST, REQUEST, { nextArgs: NEXT_ARGS, pageTimeoutMs: 50 });
    expect(view.progressive(FIRST, REQUEST).timeoutMs).toBe(12_000);
    await read.start();
    expect(read.store.get()).toMatchObject({ status: "failed", done: 2 });
    expect(read.store.get().error).toMatch(/timed out/i);
  });

  it("stops at maxPages and says so, rather than reading without end", async () => {
    const pages = vendorPages(1, 100);
    const { view } = await setUp({ acme_view_fetch: pages.handler });
    const read = view.progressive(FIRST, REQUEST, { nextArgs: NEXT_ARGS, maxPages: 3 });
    await read.start();
    expect(read.store.get()).toMatchObject({
      status: "done",
      pages: 3,
      stopped: true,
      hasMore: true,
    });
    expect(pages.calls).toHaveLength(2);
  });

  it("is done at once when the first page is the only one", async () => {
    const { view } = await setUp();
    const read = view.progressive({ rows: [{ id: "0" }], total: 1 }, REQUEST);
    expect(read.store.get()).toMatchObject({ status: "done", done: 1, hasMore: false });
    await read.start();
    expect(read.store.get().pages).toBe(1);
  });
});

describe("checkPendingSkeleton: the pending-skeleton invariant", () => {
  it("passes a view that drew the kit's skeleton", () => {
    const el = container();
    renderViewSkeleton(el, "board", { label: "Loading tasks" });
    expect(checkPendingSkeleton(el, "acme_board")).toEqual({ ok: true, violations: [] });
  });

  it("fails a view that drew nothing while pending", () => {
    const el = container();
    const result = checkPendingSkeleton(el, "acme_board");
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.rule)).toEqual(["pending-skeleton"]);
    expect(result.violations[0]?.subject).toBe("acme_board");
  });

  it("fails a skeleton a screen reader would read as boxes, or that announces nothing", () => {
    const el = container();
    el.innerHTML =
      '<div data-view-skeleton="table"><span data-view-bone></span><span data-view-bone></span></div>';
    const result = checkPendingSkeleton(el);
    expect(result.violations.map((v) => v.message)).toEqual([
      expect.stringMatching(/not aria-hidden/),
      expect.stringMatching(/no loading announcement/),
    ]);
  });

  it("fails when something on screen animates while the view waits", () => {
    const el = container();
    renderViewSkeleton(el, "table");
    el.querySelector<HTMLElement>("[data-view-bone]")!.style.animation = "pulse 1s infinite";
    const result = checkPendingSkeleton(el);
    expect(result.violations.map((v) => v.rule)).toEqual(["no-animation"]);
  });
});

describe("the pager's page timeout", () => {
  it("pageTimeoutMs bounds each page: a page that never answers fails", async () => {
    const { host, view } = await setUp();
    host.holdCalls("acme_view_fetch"); // never released
    const pager = view.pager({ endpoint_id: "issues.list" }, { pageTimeoutMs: 50 });
    await pager.start();
    expect(pager.store.get().status).toBe("failed");
    expect(pager.store.get().error).toMatch(/timed out/i);
  });

  it("default: no bound of its own, so a held page is still loading", async () => {
    const { host, view } = await setUp();
    host.holdCalls("acme_view_fetch");
    const pager = view.pager({ endpoint_id: "issues.list" });
    void pager.start();
    await new Promise((r) => setTimeout(r, 120));
    expect(pager.store.get().status).toBe("loading");
  });
});
