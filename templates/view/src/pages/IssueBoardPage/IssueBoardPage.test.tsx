import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { connectView, type ConnectedView } from "@ryanhelms/mcp-kit/view";
import { ViewProvider } from "@ryanhelms/mcp-kit/view/react";
import {
  checkPendingSkeleton,
  linkedFakeHost,
  type FakeHost,
  type FakeToolHandler,
} from "@ryanhelms/mcp-kit/testing/host";
import { FIRST_PAGE, TOOLS, boardResult, viewFetch } from "../../../dev/sample";
import { VIEW } from "../../view.config";
import { IssueBoardPage } from "./IssueBoardPage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: { root: Root; view: ConnectedView; el: HTMLElement }[] = [];
afterEach(async () => {
  for (const { root, view, el } of mounted.splice(0)) {
    act(() => root.unmount());
    el.remove();
    await view.close();
  }
});

async function mount(
  fetchPage: FakeToolHandler = viewFetch,
): Promise<{ host: FakeHost; el: HTMLElement }> {
  const { host, viewTransport } = linkedFakeHost({
    tools: TOOLS,
    callingView: VIEW.view,
    handlers: { acme_view_fetch: fetchPage },
  });
  const view = connectView({ ...VIEW, transport: viewTransport, autoResize: false });
  await Promise.all([view.ready, host.initialized]);
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  mounted.push({ root, view, el });
  await act(async () => {
    root.render(
      <ViewProvider view={view}>
        <IssueBoardPage />
      </ViewProvider>,
    );
  });
  return { host, el };
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
  });
}

const button = (el: HTMLElement, text: string) =>
  [...el.querySelectorAll("button")].find((b) => b.textContent === text);

describe("IssueBoardPage", () => {
  it("draws a static table skeleton while the host holds the result, then the rows", async () => {
    const { host, el } = await mount();
    const held = await host.holdResult({ project_id: FIRST_PAGE.project.id });
    await settle();
    expect(el.querySelector('[data-view-skeleton="table"]')?.getAttribute("aria-label")).toBe(
      "Loading issues",
    );
    // The kit's pending-skeleton invariant, as a view's own test runs it.
    expect(checkPendingSkeleton(el, VIEW.view)).toEqual({ ok: true, violations: [] });
    await act(() => held.release(boardResult()));
    await settle();
    expect(el.querySelector("h2")?.textContent).toBe("Issues on Riverside Tower");
    expect(el.querySelectorAll("tbody tr").length).toBeGreaterThanOrEqual(FIRST_PAGE.rows.length);
  });

  it("reads the rest through view_fetch, one page per call, and counts real rows", async () => {
    // Each page waits for the test, so every step can be looked at.
    const waiting: (() => void)[] = [];
    const { host, el } = await mount(
      (args) => new Promise((resolve) => waiting.push(() => void viewFetch(args).then(resolve))),
    );
    await act(() => host.sendToolResult(boardResult()));
    await settle();
    const bar = () => el.querySelector('[role="progressbar"]');
    expect(el.querySelectorAll("tbody tr")).toHaveLength(6);
    expect(bar()?.getAttribute("aria-valuetext")).toBe("Read 6 of 18");
    expect(el.querySelector('[data-view-skeleton="table"]')).not.toBeNull();
    for (const rows of [10, 14, 18]) {
      await act(async () => waiting.shift()?.());
      await settle();
      expect(el.querySelectorAll("tbody tr")).toHaveLength(rows);
    }
    expect(bar()).toBeNull();
    expect(el.querySelector("[data-view-skeleton]")).toBeNull();
    expect(host.calls.map((c) => (c.arguments.args as { offset: string }).offset)).toEqual([
      "6",
      "10",
      "14",
    ]);
    expect(
      host.calls.every(
        (c) => c.name === "acme_view_fetch" && c.arguments.view === "acme_issue_board",
      ),
    ).toBe(true);
  });

  it("a page that fails says so, keeps the rows read, and Try again reads it", async () => {
    let failOnce = true;
    const { host, el } = await mount(async (args) => {
      if ((args.args as { offset: string }).offset === "10" && failOnce) {
        failOnce = false;
        return { isError: true, content: [{ type: "text", text: "Acme timed out." }] };
      }
      return viewFetch(args);
    });
    await act(() => host.sendToolResult(boardResult()));
    await settle();
    expect(el.querySelectorAll("tbody tr")).toHaveLength(10);
    expect(el.textContent).toContain("Some issues could not be read");
    expect(el.textContent).toContain("Acme timed out.");
    expect(el.querySelector("[data-view-skeleton]")).toBeNull();
    await act(async () => button(el, "Try again")?.click());
    await settle();
    expect(el.querySelectorAll("tbody tr")).toHaveLength(18);
    expect(el.textContent).not.toContain("Some issues could not be read");
  });

  it("says so when it stops at the page limit, rather than show part of a list as all of it", async () => {
    // A vendor that always has another page and gives no total.
    const { host, el } = await mount(async (args) => {
      const offset = Number((args.args as { offset: string }).offset);
      return {
        content: [{ type: "text", text: "1 issue." }],
        structuredContent: {
          endpoint_id: "issues.list",
          data: [{ ...FIRST_PAGE.rows[0], id: String(5000 + offset) }],
          truncated: false,
          upstreamNextCursor: String(offset + 1),
        },
      };
    });
    await act(() => host.sendToolResult(boardResult({ ...FIRST_PAGE, total: undefined })));
    for (let i = 0; i < 12; i++) await settle();
    // The first page and 49 more, one row each: 50 pages.
    expect(host.calls).toHaveLength(49);
    expect(el.querySelectorAll("tbody tr")).toHaveLength(6 + 49);
    expect(el.querySelector("footer")?.textContent).toBe("Showing the first 55 issues.");
  });

  it("asks about a row in the chat, and tells the model about a selection", async () => {
    const { host, el } = await mount();
    await act(() => host.sendToolResult(boardResult()));
    await settle();
    await act(async () => button(el, "Ask")?.click());
    await settle();
    expect(host.messages).toHaveLength(1);
    expect(el.textContent).toContain("Asked in the chat.");
    await act(async () =>
      el.querySelector<HTMLButtonElement>('button[aria-pressed="false"]')?.click(),
    );
    await settle();
    expect(host.modelContext.at(-1)).toMatchObject({
      structuredContent: { selection: { id: "1000" } },
    });
  });

  it("shows empty and failed as their own states", async () => {
    const { host, el } = await mount();
    await act(() =>
      host.sendToolResult(boardResult({ ...FIRST_PAGE, rows: [], nextOffset: undefined })),
    );
    await settle();
    expect(el.textContent).toContain("No issues on this project");
    const failed = await mount();
    await act(() =>
      failed.host.sendToolResult({
        isError: true,
        content: [{ type: "text", text: "Acme said 403." }],
      }),
    );
    await settle();
    expect(failed.el.textContent).toContain("Acme said 403.");
  });
});
