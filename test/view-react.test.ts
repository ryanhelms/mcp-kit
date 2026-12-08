// @vitest-environment jsdom
import { createElement, type ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { connectView, type ConnectedView } from "../src/view/index.js";
import {
  ViewProvider,
  useHeldWrite,
  useHostContext,
  useToolResult,
  useViewFetch,
} from "../src/view/react.js";
import { linkedFakeHost, type FakeHostTool } from "../src/testing/host.js";

/*
 * The React half: hooks over the view's stores, rendered in
 * jsdom against the fake host. Decision: they live at
 * @ryanhelms/mcp-kit/view/react with react as an optional peer, so a view
 * without React pays nothing for them.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: { root: Root; view: ConnectedView }[] = [];
afterEach(async () => {
  for (const { root, view } of mounted.splice(0)) {
    act(() => root.unmount());
    await view.close();
  }
});

const TOOLS: FakeHostTool[] = [
  {
    name: "acme_view_fetch",
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "acme_view_write",
    annotations: { readOnlyHint: false },
    _meta: { ui: { visibility: ["app"] } },
  },
];

async function mount(children: ReactNode, handlers = {}) {
  const { host, viewTransport } = linkedFakeHost({
    tools: TOOLS,
    handlers,
    hostContext: { theme: "dark" },
  });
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
  mounted.push({ root, view });
  await act(async () => {
    root.render(createElement(ViewProvider, { view }, children));
  });
  return { host, view, el };
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });
}

function ToolResultProbe() {
  const result = useToolResult();
  const context = useHostContext();
  return createElement(
    "p",
    { "data-status": result.status, "data-theme": context?.theme ?? "" },
    result.summary ?? "",
  );
}

function FetchProbe() {
  const page = useViewFetch({ endpoint_id: "issues.list" });
  return createElement(
    "button",
    {
      "data-status": page.status,
      "data-more": String(page.hasMore),
      onClick: () => void page.loadMore(),
    },
    page.rows.map((r) => (r as { id: string }).id).join(","),
  );
}

function TimeoutProbe() {
  const page = useViewFetch({ endpoint_id: "issues.list" }, { pageTimeoutMs: 50 });
  return createElement("p", { "data-status": page.status }, page.error ?? "");
}

function FirstPageProbe() {
  const page = useViewFetch(
    { endpoint_id: "pages.query", body: { filter: "open" } },
    {
      firstPage: (r) => {
        const data = r.data as { rows: unknown[]; next?: string };
        return { rows: data.rows, ...(data.next ? { upstreamNextCursor: data.next } : {}) };
      },
      upstreamCursor: { param: "start_cursor", in: "body" },
    },
  );
  return createElement(
    "button",
    {
      "data-status": page.status,
      "data-more": String(page.hasMore),
      onClick: () => void page.loadMore(),
    },
    page.rows.map((r) => (r as { id: string }).id).join(","),
  );
}

function WriteProbe() {
  const [write, start] = useHeldWrite();
  return createElement(
    "button",
    {
      "data-status": write?.status ?? "none",
      onClick: () => start("acme_view_write", { endpoint_id: "x" }),
    },
    write?.message ?? "",
  );
}

describe("@ryanhelms/mcp-kit/view/react", () => {
  it("useToolResult and useHostContext re-render when the host sends a result", async () => {
    const { host, el } = await mount(createElement(ToolResultProbe));
    const p = el.querySelector("p")!;
    expect(p.dataset.status).toBe("loading");
    expect(p.dataset.theme).toBe("dark");
    await act(async () => {
      await host.sendToolResult({
        content: [{ type: "text", text: "3 issues." }],
        structuredContent: { rows: [{ id: "1" }] },
      });
    });
    await flush();
    expect(p.dataset.status).toBe("ready");
    expect(p.textContent).toBe("3 issues.");
  });

  it("useViewFetch with firstPage starts from the tool result, then pages by body cursor", async () => {
    const calls: unknown[] = [];
    const { host, el } = await mount(createElement(FirstPageProbe), {
      acme_view_fetch: async (args: Record<string, unknown>) => {
        calls.push(args);
        return {
          content: [{ type: "text", text: "1 row." }],
          structuredContent: { endpoint_id: "pages.query", data: [{ id: "b" }], truncated: false },
        };
      },
    });
    const button = el.querySelector("button")!;
    await flush();
    // Waiting for the tool result: no fetch of its own.
    expect(calls).toEqual([]);
    await act(async () => {
      await host.sendToolResult({
        content: [{ type: "text", text: "1 row." }],
        structuredContent: { rows: [{ id: "a" }], next: "c2" },
      });
    });
    await flush();
    expect(calls).toEqual([]);
    expect(button.textContent).toBe("a");
    expect(button.dataset.more).toBe("true");
    await act(async () => button.click());
    await flush();
    expect(button.textContent).toBe("a,b");
    expect(calls).toEqual([
      {
        view: "acme_board",
        endpoint_id: "pages.query",
        body: { filter: "open", start_cursor: "c2" },
      },
    ]);
  });

  it("useViewFetch loads on mount and pages on demand", async () => {
    const { el } = await mount(createElement(FetchProbe), {
      acme_view_fetch: async (args: Record<string, unknown>) => ({
        content: [{ type: "text", text: "rows" }],
        structuredContent: args.cursor
          ? { endpoint_id: "issues.list", data: [{ id: "b" }], truncated: false }
          : { endpoint_id: "issues.list", data: [{ id: "a" }], truncated: true, nextCursor: "n" },
      }),
    });
    await flush();
    const button = el.querySelector("button")!;
    expect(button.dataset.status).toBe("ready");
    expect(button.dataset.more).toBe("true");
    expect(button.textContent).toBe("a");
    await act(async () => button.click());
    await flush();
    expect(button.textContent).toBe("a,b");
    expect(button.dataset.more).toBe("false");
  });

  it("useViewFetch passes pageTimeoutMs to the pager", async () => {
    const { el } = await mount(createElement(TimeoutProbe), {
      acme_view_fetch: () => new Promise(() => {}), // never answers
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120));
    });
    await flush();
    const p = el.querySelector("p")!;
    expect(p.dataset.status).toBe("failed");
    expect(p.textContent).toMatch(/timed out/i);
  });

  it("useHeldWrite shows pending, then the outcome", async () => {
    const { host, el } = await mount(createElement(WriteProbe));
    const held = host.holdCalls("acme_view_write");
    const button = el.querySelector("button")!;
    expect(button.dataset.status).toBe("none");
    await act(async () => button.click());
    expect(button.dataset.status).toBe("pending");
    await held.waitForCall();
    await act(async () =>
      held.release({ content: [{ type: "text", text: "Saved." }], structuredContent: {} }),
    );
    await flush();
    expect(button.dataset.status).toBe("done");
    expect(button.textContent).toBe("Saved.");
  });

  it("a hook outside ViewProvider says what is missing", () => {
    const el = document.createElement("div");
    const root = createRoot(el);
    const errors: unknown[] = [];
    const onError = (e: ErrorEvent) => {
      errors.push(e.error);
      e.preventDefault();
    };
    window.addEventListener("error", onError);
    try {
      expect(() => act(() => root.render(createElement(ToolResultProbe)))).toThrow(
        /inside <ViewProvider>/,
      );
    } finally {
      window.removeEventListener("error", onError);
      act(() => root.unmount());
    }
  });
});
