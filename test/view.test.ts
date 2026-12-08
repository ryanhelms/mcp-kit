// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  applyHostTheme,
  HOST_STYLE_TOKEN_MAP,
  TOKEN_STYLESHEETS,
  WAITING_FOR_CONFIRMATION,
  connectView,
  sendUserMessage,
  viewState,
  type ConnectedView,
} from "../src/view/index.js";
import { linkedFakeHost, type FakeHostTool } from "../src/testing/host.js";

/*
 * @ryanhelms/mcp-kit/view, run in jsdom against the testing
 * fake host (an ext-apps AppBridge with no MCP client, every handler wired by
 * hand, as a real host's app frame would be).
 */

const views: ConnectedView[] = [];
afterEach(async () => {
  for (const v of views.splice(0)) await v.close();
  document.documentElement.removeAttribute("style");
  document.documentElement.removeAttribute("data-theme");
});

const ROWS = [
  { id: "1", title: "Leak" },
  { id: "2", title: "Crack" },
];

const TOOLS: FakeHostTool[] = [
  {
    name: "acme_issue_board",
    inputSchema: { type: "object" },
    _meta: { ui: { resourceUri: "ui://acme/issue_board/v1" } },
  },
  {
    name: "acme_view_fetch",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "acme_view_write",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: false },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "acme_model_only",
    inputSchema: { type: "object" },
    _meta: { ui: { visibility: ["model"] } },
  },
  {
    name: "acme_write_no_visibility",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: false },
  },
];

async function setUp(hostOptions: Parameters<typeof linkedFakeHost>[0] = {}) {
  const { host, viewTransport } = linkedFakeHost({ tools: TOOLS, ...hostOptions });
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
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

describe("connectView: the tool result", () => {
  it("starts loading, then shows the host's result: data, summary and the input", async () => {
    const { host, view } = await setUp();
    expect(viewState(view.toolResult.get())).toBe("loading");
    await host.sendToolInput({ project_id: "p1" });
    await host.sendToolResult({
      content: [{ type: "text", text: "2 open issues." }],
      structuredContent: { rows: ROWS },
      _meta: { truncated: true, nextCursor: "c1" },
    });
    await settle();
    const snap = view.toolResult.get();
    expect(viewState(snap)).toBe("ready");
    expect(snap.input).toEqual({ project_id: "p1" });
    expect(snap.data).toEqual({ rows: ROWS });
    expect(snap.summary).toBe("2 open issues.");
    expect(snap.truncated).toBe(true);
    expect(snap.nextCursor).toBe("c1");
  });

  it("is empty when the data's rows are empty: a third state, not loading and not failed", async () => {
    const { host, view } = await setUp();
    await host.sendToolResult({
      content: [{ type: "text", text: "None." }],
      structuredContent: { rows: [] },
    });
    await settle();
    expect(viewState(view.toolResult.get())).toBe("empty");
  });

  it("fails with the tool's own text when the result is an error", async () => {
    const { host, view } = await setUp();
    await host.sendToolResult({
      isError: true,
      content: [{ type: "text", text: "Procore said 403." }],
    });
    await settle();
    const snap = view.toolResult.get();
    expect(viewState(snap)).toBe("failed");
    expect(snap.error).toBe("Procore said 403.");
  });

  it("fails when the host cancels the tool call", async () => {
    const { host, view } = await setUp();
    await host.sendToolCancelled("The person stopped the run.");
    await settle();
    expect(viewState(view.toolResult.get())).toBe("failed");
    expect(view.toolResult.get().error).toMatch(/stopped/);
  });
});

describe("connectView: host theming onto the kit's tokens", () => {
  it("maps each host style variable onto the token names, and follows a theme change", async () => {
    const { host } = await setUp({
      hostContext: {
        theme: "dark",
        styles: {
          variables: {
            "--color-background-primary": "#101418",
            "--color-text-primary": "#f4f6f8",
            "--border-radius-md": "6px",
          } as never,
        },
      },
    });
    await settle();
    const root = document.documentElement;
    expect(root.getAttribute("data-theme")).toBe("dark");
    expect(root.style.getPropertyValue("--surface-card")).toBe("#101418");
    expect(root.style.getPropertyValue("--surface-page")).toBe("#101418");
    expect(root.style.getPropertyValue("--text-body")).toBe("#f4f6f8");
    expect(root.style.getPropertyValue("--radius-md")).toBe("6px");
    // The spec's own names are set too, for a view that reads them.
    expect(root.style.getPropertyValue("--color-background-primary")).toBe("#101418");

    host.setHostContext({
      theme: "light",
      styles: { variables: { "--color-background-primary": "#ffffff" } as never },
    });
    await settle();
    expect(root.getAttribute("data-theme")).toBe("light");
    expect(root.style.getPropertyValue("--surface-card")).toBe("#ffffff");
    // A variable the host stopped sending no longer overrides the token.
    expect(root.style.getPropertyValue("--text-body")).toBe("");
    expect(root.style.getPropertyValue("--radius-md")).toBe("");
  });

  it("lists every token name the adapter writes (a token rename must change this list)", () => {
    const tokens = [...new Set(Object.values(HOST_STYLE_TOKEN_MAP).flat())].sort();
    expect(tokens).toEqual(
      [
        "--border-default",
        "--border-hairline",
        "--border-strong-color",
        "--font-body",
        "--font-display",
        "--font-mono",
        "--fs-body",
        "--fs-body-lg",
        "--fs-sm",
        "--fw-bold",
        "--fw-medium",
        "--fw-regular",
        "--fw-semibold",
        "--radius-lg",
        "--radius-md",
        "--radius-pill",
        "--radius-sm",
        "--radius-xs",
        "--shadow-card",
        "--shadow-card-hover",
        "--shadow-overlay",
        "--status-crit",
        "--status-crit-bg",
        "--status-ok",
        "--status-ok-bg",
        "--status-warn",
        "--status-warn-bg",
        "--surface-card",
        "--surface-dark",
        "--surface-page",
        "--surface-subtle",
        "--text-body",
        "--text-error",
        "--text-heading",
        "--text-muted",
        "--text-on-dark",
      ].sort(),
    );
  });

  it("names the one token stylesheet: the kit's own tokens.css", () => {
    expect(TOKEN_STYLESHEETS).toEqual(["@ryanhelms/mcp-kit/view/tokens.css"]);
  });
});

describe("host context the view cannot take (ext-apps 1.7.5)", () => {
  it("an unknown style variable fails the handshake; the view shows failed instead of loading for ever", async () => {
    // A raw AppBridge, because the fake host refuses to send this.
    const [hostTransport, viewTransport] = InMemoryTransport.createLinkedPair();
    const bridge = new AppBridge(
      null,
      { name: "careless-host", version: "1" },
      {},
      {
        hostContext: { theme: "light", styles: { variables: { "--not-in-spec": "red" } } } as never,
      },
    );
    await bridge.connect(hostTransport);
    const view = connectView({
      name: "v",
      version: "1",
      transport: viewTransport,
      autoResize: false,
    });
    views.push(view);
    await expect(view.ready).rejects.toThrow(/unrecognized_keys|--not-in-spec/);
    expect(view.toolResult.get()).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/^The view could not connect to the host/),
    });
  });

  it("the fake host refuses to send one, at the start or later, so a host's own test catches it", async () => {
    expect(() =>
      linkedFakeHost({
        hostContext: { styles: { variables: { "--not-in-spec": "red" } } } as never,
      }),
    ).toThrow(/--not-in-spec/);
    const { host } = await setUp();
    expect(() =>
      host.setHostContext({
        theme: "dark",
        styles: { variables: { "--brand-teal": "#0a8" } },
      } as never),
    ).toThrow(/--brand-teal/);
  });

  it("applyHostTheme writes spec variables only, and ignores anything else it is handed", () => {
    const root = document.createElement("div");
    const set = applyHostTheme(
      {
        theme: "dark",
        styles: {
          variables: {
            "--not-in-spec": "red",
            "--color-text-primary": 5,
            "--border-radius-md": "4px",
            color: "blue",
          },
        },
      } as never,
      root,
    );
    expect([...set].sort()).toEqual(["--border-radius-md", "--radius-md"]);
    expect(root.style.getPropertyValue("--not-in-spec")).toBe("");
    expect(root.style.getPropertyValue("--text-body")).toBe("");
    expect(root.getAttribute("data-theme")).toBe("dark");
    // A theme that is neither light nor dark leaves the attribute alone.
    applyHostTheme({ theme: "sepia" } as never, root, set);
    expect(root.getAttribute("data-theme")).toBe("dark");
  });
});

describe("connectView: view_fetch paging", () => {
  it("calls <prefix>_view_fetch with the view's name and pages with the cursor", async () => {
    const { host, view } = await setUp({
      handlers: {
        acme_view_fetch: async (args) => {
          if (args.cursor === "c2") {
            return {
              content: [{ type: "text", text: "1 row." }],
              structuredContent: {
                endpoint_id: "issues.list",
                data: [{ id: "3" }],
                truncated: false,
              },
            };
          }
          return {
            content: [{ type: "text", text: "2 rows." }],
            structuredContent: {
              endpoint_id: "issues.list",
              data: [{ id: "1" }, { id: "2" }],
              truncated: true,
              nextCursor: "c2",
              total: 3,
            },
          };
        },
      },
    });
    const pager = view.pager({ endpoint_id: "issues.list", args: { project_id: "p" } });
    await pager.start();
    expect(pager.store.get()).toMatchObject({ status: "ready", hasMore: true, total: 3 });
    await pager.loadMore();
    expect(pager.store.get()).toMatchObject({
      status: "ready",
      rows: [{ id: "1" }, { id: "2" }, { id: "3" }],
      hasMore: false,
    });
    expect(host.calls.map((c) => c.arguments)).toEqual([
      { view: "acme_issue_board", endpoint_id: "issues.list", args: { project_id: "p" } },
      { view: "acme_issue_board", cursor: "c2" },
    ]);
  });

  it("follows the vendor's own next page through nextArgs when no kit cursor is left", async () => {
    const { host, view } = await setUp({
      handlers: {
        acme_view_fetch: async (args) => ({
          content: [{ type: "text", text: "rows" }],
          structuredContent: {
            endpoint_id: "issues.list",
            data: [{ id: String((args.args as { offset?: string })?.offset ?? "0") }],
            truncated: false,
            ...(args.args && (args.args as { offset?: string }).offset
              ? {}
              : { upstreamNextCursor: "25" }),
          },
        }),
      },
    });
    const pager = view.pager(
      { endpoint_id: "issues.list", args: { project_id: "p" } },
      { nextArgs: (upstream, args) => ({ ...args, offset: upstream }) },
    );
    await pager.start();
    expect(pager.store.get().hasMore).toBe(true);
    await pager.loadMore();
    expect(pager.store.get().rows).toEqual([{ id: "0" }, { id: "25" }]);
    expect(host.calls[1]?.arguments).toEqual({
      view: "acme_issue_board",
      endpoint_id: "issues.list",
      args: { project_id: "p", offset: "25" },
    });
  });

  it("Follows a body cursor to page two, keeping the first page's body", async () => {
    const { host, view } = await setUp({
      handlers: {
        acme_view_fetch: async (args) => {
          const body = (args.body ?? {}) as { start_cursor?: string };
          return {
            content: [{ type: "text", text: "rows" }],
            structuredContent: {
              endpoint_id: "pages.query",
              data: [{ id: body.start_cursor ?? "first" }],
              truncated: false,
              ...(body.start_cursor
                ? {}
                : {
                    upstreamNextCursor: "c2",
                    upstreamCursorParam: "start_cursor",
                    upstreamCursorIn: "body",
                  }),
            },
          };
        },
      },
    });
    const pager = view.pager(
      { endpoint_id: "pages.query", args: { project_id: "p" }, body: { filter: "open" } },
      { upstreamCursor: "follow" },
    );
    await pager.start();
    expect(pager.store.get().hasMore).toBe(true);
    await pager.loadMore();
    expect(pager.store.get()).toMatchObject({
      rows: [{ id: "first" }, { id: "c2" }],
      hasMore: false,
    });
    expect(host.calls[1]?.arguments).toEqual({
      view: "acme_issue_board",
      endpoint_id: "pages.query",
      args: { project_id: "p" },
      body: { filter: "open", start_cursor: "c2" },
    });
  });

  it("Without upstreamCursor, a body cursor still ends paging (default unchanged)", async () => {
    const { view } = await setUp({
      handlers: {
        acme_view_fetch: async () => ({
          content: [{ type: "text", text: "rows" }],
          structuredContent: {
            endpoint_id: "pages.query",
            data: [{ id: "first" }],
            truncated: false,
            upstreamNextCursor: "c2",
            upstreamCursorParam: "start_cursor",
            upstreamCursorIn: "body",
          },
        }),
      },
    });
    const pager = view.pager({ endpoint_id: "pages.query", body: {} });
    await pager.start();
    expect(pager.store.get().hasMore).toBe(false);
  });

  it("Starts from the tool result's first page without a call, then pages on", async () => {
    const { host, view } = await setUp({
      handlers: {
        acme_view_fetch: async () => ({
          content: [{ type: "text", text: "rows" }],
          structuredContent: { endpoint_id: "pages.query", data: [{ id: "c2" }], truncated: false },
        }),
      },
    });
    const pager = view.pager(
      { endpoint_id: "pages.query", body: { filter: "open" } },
      {
        upstreamCursor: { param: "start_cursor", in: "body" },
        firstPage: { rows: [{ id: "first" }], total: 2, upstreamNextCursor: "c2" },
      },
    );
    await pager.start();
    expect(host.calls).toEqual([]);
    expect(pager.store.get()).toMatchObject({
      status: "ready",
      rows: [{ id: "first" }],
      total: 2,
      hasMore: true,
    });
    await pager.loadMore();
    expect(pager.store.get().rows).toEqual([{ id: "first" }, { id: "c2" }]);
    expect(host.calls.map((c) => c.arguments)).toEqual([
      {
        view: "acme_issue_board",
        endpoint_id: "pages.query",
        body: { filter: "open", start_cursor: "c2" },
      },
    ]);
    await pager.refetch();
    expect(host.calls).toHaveLength(2);
  });

  it("shows failed with the tool's text, and empty for no rows", async () => {
    const { view } = await setUp({
      handlers: {
        acme_view_fetch: async (args) =>
          args.endpoint_id === "bad"
            ? { isError: true, content: [{ type: "text", text: "Not declared." }] }
            : {
                content: [{ type: "text", text: "0" }],
                structuredContent: { endpoint_id: "x", data: [], truncated: false },
              },
      },
    });
    const bad = view.pager({ endpoint_id: "bad" });
    await bad.start();
    expect(bad.store.get()).toMatchObject({ status: "failed", error: "Not declared." });
    const none = view.pager({ endpoint_id: "x" });
    await none.start();
    expect(none.store.get().status).toBe("empty");
  });
});

describe("connectView: talking to the conversation", () => {
  it("askAbout sends one ui/message with the question and the record", async () => {
    const { host, view } = await setUp();
    const outcome = await view.askAbout(
      { id: "7", title: "Leak" },
      { question: "Why is this late?" },
    );
    expect(outcome).toEqual({ ok: true });
    expect(host.messages).toHaveLength(1);
    const text = host.messages[0]?.content.map((b) => (b as { text: string }).text).join("");
    expect(text).toContain("Why is this late?");
    expect(text).toContain('"title":"Leak"');
  });

  it("askAbout refuses a second message while the first is in flight", async () => {
    const { host, view } = await setUp();
    const release = host.holdMessages();
    const first = view.askAbout({ id: "1" });
    const second = await view.askAbout({ id: "2" });
    expect(second.ok).toBe(false);
    release();
    expect(await first).toEqual({ ok: true });
  });

  it("selectForModel replaces the view's model context without sending a message", async () => {
    const { host, view } = await setUp();
    await view.selectForModel({ id: "7" }, { summary: "Selected issue 7." });
    expect(host.messages).toHaveLength(0);
    expect(host.modelContext.at(-1)).toEqual({
      content: [{ type: "text", text: "Selected issue 7." }],
      structuredContent: { selection: { id: "7" } },
    });
  });

  it("openRecord opens a web link through the host, and refuses anything else itself", async () => {
    const { host, view } = await setUp();
    expect(await view.openRecord("https://app.procore.com/rfis/7")).toEqual({ ok: true });
    expect((await view.openRecord("javascript:alert(1)")).ok).toBe(false);
    expect(host.links).toEqual(["https://app.procore.com/rfis/7"]);
  });

  it("treats a host's { isError: true } answer (1.7.5) as a failure, like a JSON-RPC error (spec)", async () => {
    const { view } = await setUp({ refuseLinks: "isError" });
    expect((await view.openRecord("https://x.example/1")).ok).toBe(false);
    const { view: strict } = await setUp({ refuseLinks: "error" });
    expect((await strict.openRecord("https://x.example/1")).ok).toBe(false);
  });

  it("sendUserMessage falls back to the spec's single-object content when a host refuses the array", async () => {
    const sent: unknown[] = [];
    const strictHost = {
      sendMessage: async (params: { content: unknown }) => {
        sent.push(params.content);
        if (Array.isArray(params.content))
          throw Object.assign(new Error("invalid"), { code: -32602 });
        return {};
      },
    };
    expect(await sendUserMessage(strictHost as never, "hello")).toEqual({ ok: true });
    expect(sent).toEqual([[{ type: "text", text: "hello" }], { type: "text", text: "hello" }]);
  });
});

describe("connectView: a held write (correction 11)", () => {
  it("passes a longer timeout than the SDK's 60 s and resolves when the person confirms", async () => {
    const { host, view } = await setUp();
    const held = host.holdCalls("acme_view_write");
    const write = view.heldWrite("acme_view_write", {
      view: "acme_issue_board",
      endpoint_id: "issues.update",
    });
    expect(write.store.get().status).toBe("pending");
    await held.waitForCall();
    held.release({
      content: [{ type: "text", text: "Updated." }],
      structuredContent: { endpoint_id: "issues.update", data: {} },
    });
    await write.settled;
    expect(write.store.get()).toMatchObject({ status: "done" });
    expect(write.timeoutMs).toBeGreaterThan(60_000);
  });

  it("says it is waiting for confirmation in the chat when the hold runs out, then reads the stored outcome", async () => {
    const { host, view } = await setUp();
    host.holdCalls("acme_view_write");
    let polls = 0;
    const write = view.heldWrite(
      "acme_view_write",
      { view: "acme_issue_board", endpoint_id: "issues.update" },
      {
        holdMs: 30,
        pollMs: 10,
        readOutcome: async () => {
          polls += 1;
          return polls < 2 ? undefined : { done: true };
        },
      },
    );
    await write.settled;
    expect(write.store.get().message).toBe(WAITING_FOR_CONFIRMATION);
    await new Promise((r) => setTimeout(r, 80));
    expect(write.store.get().status).toBe("done");
  });

  it("shows not done with the host's reason when the person cancels", async () => {
    const { host, view } = await setUp();
    const held = host.holdCalls("acme_view_write");
    const write = view.heldWrite("acme_view_write", {});
    await held.waitForCall();
    held.release({ isError: true, content: [{ type: "text", text: "Cancelled by the person." }] });
    await write.settled;
    expect(write.store.get()).toMatchObject({
      status: "notDone",
      message: "Cancelled by the person.",
    });
  });
});

describe("the fake host enforces visibility as a host must", () => {
  it("refuses a model-only tool and a write that does not list app explicitly", async () => {
    const { view, host } = await setUp();
    await expect(view.callTool("acme_model_only", {})).rejects.toThrow(
      /not callable from this view/,
    );
    await expect(view.callTool("acme_write_no_visibility", {})).rejects.toThrow(
      /not callable from this view/,
    );
    expect(host.calls).toEqual([]);
  });
});

describe("connectView: teardown", () => {
  it("runs the view's cleanups and stops its pagers when the host tears it down", async () => {
    const { host, view } = await setUp();
    let cleaned = 0;
    view.onTeardown(() => {
      cleaned += 1;
    });
    const pager = view.pager({ endpoint_id: "issues.list" });
    await host.teardown();
    expect(cleaned).toBe(1);
    await pager.start();
    expect(pager.store.get().status).toBe("failed");
    expect(host.calls).toEqual([]);
  });
});
