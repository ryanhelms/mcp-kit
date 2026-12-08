/**
 * A fake MCP Apps host for view tests and dev pages, built on ext-apps'
 * `AppBridge` the way a real host's app frame is: the
 * bridge gets a `null` client, so nothing is forwarded to a server, and every
 * handler is wired by hand.
 *
 * It enforces the host's visibility rule before a handler runs: a view may
 * call a tool only if `"app"` is in its `visibility`, or if it lists no
 * visibility and is read-only (correction 4: a write must list `"app"`
 * itself). A refused call never reaches `calls` or a handler.
 *
 * It honours CALLING_VIEW_ARG_META_KEY, as a real host must: when a tool
 * names an argument under that key, the host overwrites it with the model
 * tool name of the view it draws (`callingView`), whatever the view sent.
 * Without `callingView` it refuses such a call rather than pass the view's
 * own claim on.
 *
 * Browser-safe: no Node built-ins, so a template's dev page can use it over a
 * PostMessageTransport to an iframe.
 */
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult, ContentBlock, Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  CALLING_VIEW_ARG_META_KEY,
  MCP_UI_STYLE_VARIABLES,
  type ViewInvariantResult,
  type ViewInvariantViolation,
} from "../apps/contract/index.js";
import { describeAnimation, findCssAnimation, type AnimationFinding } from "../apps/motion.js";

/** A tool as `tools/list` lists it; only what the visibility rule reads is required. */
export type FakeHostTool = Pick<Tool, "name"> & Partial<Omit<Tool, "name">>;

export type FakeToolHandler = (args: Record<string, unknown>) => Promise<CallToolResult>;

export interface FakeHostOptions {
  /** The tools the host knows, for its visibility rule. A tool not listed is refused. */
  tools?: readonly FakeHostTool[];
  /**
   * The model tool name of the view this host draws, as a real host knows it
   * from the tool result that opened the frame. The host writes it into the
   * argument a tool names under CALLING_VIEW_ARG_META_KEY.
   */
  callingView?: string;
  /** What each callable tool answers. A callable tool with no handler answers an error. */
  handlers?: Record<string, FakeToolHandler>;
  /** The host context sent at `ui/initialize`: theme, style variables, locale. */
  hostContext?: McpUiHostContext;
  /** How the host refuses `ui/open-link`, to test both answers: 1.7.5's `{isError}` or a JSON-RPC error. */
  refuseLinks?: "isError" | "error";
  hostInfo?: { name: string; version: string };
}

export interface FakeHostCall {
  name: string;
  arguments: Record<string, unknown>;
}

export interface HeldCalls {
  /** Resolves with the next held call once the view has sent it. */
  waitForCall(): Promise<FakeHostCall>;
  /** Answers every held call so far, and any later one at once. */
  release(result: CallToolResult): void;
}

/** A tool call the host has started and not finished: the view has its input and no result. */
export interface HeldResult {
  /** The input the host sent. */
  input: Record<string, unknown>;
  /** True until the result, an error or a cancellation is sent. */
  readonly held: boolean;
  /** Sends the result, as the host does when the call finishes. */
  release(result: CallToolResult): Promise<void>;
  /** Sends an error result with this text, as the host does when the call fails. */
  fail(text: string): Promise<void>;
  /** Sends a cancellation instead of a result. */
  cancel(reason?: string): Promise<void>;
}

export interface FakeHost {
  bridge: AppBridge;
  /** Resolves when the view has sent `ui/notifications/initialized`. */
  initialized: Promise<void>;
  /** Calls that passed the visibility rule, in order. */
  calls: FakeHostCall[];
  /** `ui/message` requests, with content always as an array of blocks. */
  messages: { role: string; content: ContentBlock[] }[];
  modelContext: Record<string, unknown>[];
  links: string[];
  sizes: { width?: number; height?: number }[];
  sendToolInput(args: Record<string, unknown>): Promise<void>;
  sendToolResult(result: CallToolResult): Promise<void>;
  sendToolCancelled(reason?: string): Promise<void>;
  setHostContext(context: McpUiHostContext): void;
  /** Holds every `ui/message` until the returned function runs. */
  holdMessages(): () => void;
  /** Holds calls to one tool, as a host holds a write for confirmation. */
  holdCalls(name: string): HeldCalls;
  /**
   * The "hold the result" mode: sends the tool's input and holds
   * its result, as a host does while a call runs, so a test can look at
   * what the view draws with its input and no result. Pair it with
   * {@link checkPendingSkeleton}, then release the result.
   */
  holdResult(input?: Record<string, unknown>): Promise<HeldResult>;
  teardown(): Promise<void>;
  close(): Promise<void>;
}

const SPEC_VARIABLES: ReadonlySet<string> = new Set(MCP_UI_STYLE_VARIABLES);

/**
 * Throws when a host context carries a style variable outside the spec.
 * ext-apps 1.7.5's App refuses the whole handshake over one such key, so a
 * real host that sent it would leave the view blank; the fake host refuses
 * to send it, so the host's own test fails instead.
 */
export function assertSpecHostContext(context: McpUiHostContext | undefined): void {
  const variables = (context?.styles?.variables ?? {}) as Record<string, unknown>;
  const unknown = Object.keys(variables).filter((k) => !SPEC_VARIABLES.has(k));
  if (unknown.length > 0) {
    throw new Error(
      `hostContext.styles.variables has keys outside the MCP Apps spec: ${unknown.join(", ")}. ` +
        "ext-apps 1.7.5 refuses the handshake over them, so the view would never connect.",
    );
  }
}

/** Why a host refuses a call before it leaves the browser; null when it may go. */
export function appCallRefusal(tool: FakeHostTool | undefined): string | null {
  if (!tool) return "is not a tool this host knows";
  const ui = (tool._meta as { ui?: { visibility?: unknown } } | undefined)?.ui;
  const visibility = Array.isArray(ui?.visibility) ? (ui.visibility as unknown[]) : undefined;
  if (visibility)
    return visibility.includes("app") ? null : 'does not list "app" in its visibility';
  return tool.annotations?.readOnlyHint === true
    ? null
    : 'is a write that does not list "app" in its visibility';
}

/**
 * The arguments a host passes on for one app call: the view's own, with the
 * argument the tool names under CALLING_VIEW_ARG_META_KEY set to the calling
 * view. Throws when the tool asks for the calling view and the host does not
 * know it, or when the key's value is not an argument name.
 */
export function withCallingView(
  tool: FakeHostTool,
  args: Record<string, unknown>,
  callingView: string | undefined,
): Record<string, unknown> {
  const meta = tool._meta as Record<string, unknown> | undefined;
  if (meta === undefined || !(CALLING_VIEW_ARG_META_KEY in meta)) return args;
  const arg = meta[CALLING_VIEW_ARG_META_KEY];
  if (typeof arg !== "string" || arg.length === 0) {
    throw new Error(
      `${tool.name} has a ${CALLING_VIEW_ARG_META_KEY} that is not an argument name.`,
    );
  }
  if (callingView === undefined) {
    throw new Error(
      `${tool.name} asks the host to name the calling view in "${arg}", and this fake host ` +
        "does not know which view it draws: pass callingView.",
    );
  }
  return { ...args, [arg]: callingView };
}

function blocks(content: unknown): ContentBlock[] {
  if (Array.isArray(content)) return content as ContentBlock[];
  return content === undefined ? [] : [content as ContentBlock];
}

/** A fake host on the given transport (its end of an in-memory pair, or a PostMessageTransport). */
export function createFakeHost(transport: Transport, options: FakeHostOptions = {}): FakeHost {
  assertSpecHostContext(options.hostContext);
  const bridge = new AppBridge(
    null,
    options.hostInfo ?? { name: "mcp-kit-fake-host", version: "1.0.0" },
    {
      openLinks: {},
      serverTools: {},
      serverResources: {},
      logging: {},
      updateModelContext: { text: {}, structuredContent: {} },
      message: { text: {} },
    },
    { hostContext: options.hostContext ?? { theme: "light" } },
  );

  const tools = new Map((options.tools ?? []).map((t) => [t.name, t]));
  const calls: FakeHostCall[] = [];
  const messages: FakeHost["messages"] = [];
  const modelContext: Record<string, unknown>[] = [];
  const links: string[] = [];
  const sizes: FakeHost["sizes"] = [];

  let messageGate: Promise<void> | undefined;
  const holds = new Map<
    string,
    {
      waiting: ((c: FakeHostCall) => void)[];
      seen: FakeHostCall[];
      answer?: CallToolResult;
      pending: ((r: CallToolResult) => void)[];
    }
  >();

  let markInitialized: () => void = () => {};
  const initialized = new Promise<void>((resolve) => {
    markInitialized = resolve;
  });
  bridge.oninitialized = () => markInitialized();

  bridge.oncalltool = async (params) => {
    const tool = tools.get(params.name);
    const refusal = appCallRefusal(tool);
    if (!tool || refusal) {
      throw new Error(
        `${params.name} is not callable from this view: it ${refusal ?? "is not a tool this host knows"}.`,
      );
    }
    const call = {
      name: params.name,
      arguments: withCallingView(
        tool,
        (params.arguments ?? {}) as Record<string, unknown>,
        options.callingView,
      ),
    };
    calls.push(call);
    const hold = holds.get(params.name);
    if (hold) {
      const waiter = hold.waiting.shift();
      if (waiter) waiter(call);
      else hold.seen.push(call);
      if (hold.answer) return hold.answer;
      return new Promise<CallToolResult>((resolve) => hold.pending.push(resolve));
    }
    const handler = options.handlers?.[params.name];
    if (!handler) {
      return {
        isError: true,
        content: [{ type: "text", text: `The fake host has no handler for ${params.name}.` }],
      };
    }
    return handler(call.arguments);
  };

  bridge.onmessage = async (params) => {
    if (messageGate) await messageGate;
    messages.push({ role: params.role, content: blocks(params.content) });
    return {};
  };

  bridge.onupdatemodelcontext = async (params) => {
    modelContext.push({ ...params });
    return {};
  };

  bridge.onopenlink = async (params) => {
    if (options.refuseLinks === "error") throw new Error("The host refused the link.");
    if (options.refuseLinks === "isError") return { isError: true };
    links.push(params.url);
    return {};
  };

  bridge.onsizechange = (params) => {
    sizes.push({ ...params });
  };

  const connected = bridge.connect(transport);

  return {
    bridge,
    initialized: connected.then(() => initialized),
    calls,
    messages,
    modelContext,
    links,
    sizes,
    sendToolInput: (args) => bridge.sendToolInput({ arguments: args }),
    sendToolResult: (result) => bridge.sendToolResult(result),
    sendToolCancelled: (reason) => bridge.sendToolCancelled(reason === undefined ? {} : { reason }),
    setHostContext: (context) => {
      assertSpecHostContext(context);
      bridge.setHostContext(context);
    },
    holdMessages() {
      let open: () => void = () => {};
      messageGate = new Promise<void>((resolve) => {
        open = resolve;
      });
      return () => {
        messageGate = undefined;
        open();
      };
    },
    holdCalls(name) {
      const hold = { waiting: [], seen: [], pending: [] } as NonNullable<
        ReturnType<typeof holds.get>
      >;
      holds.set(name, hold);
      return {
        waitForCall() {
          const seen = hold.seen.shift();
          if (seen) return Promise.resolve(seen);
          return new Promise<FakeHostCall>((resolve) => hold.waiting.push(resolve));
        },
        release(result) {
          hold.answer = result;
          for (const resolve of hold.pending.splice(0)) resolve(result);
        },
      };
    },
    async holdResult(input = {}) {
      await bridge.sendToolInput({ arguments: input });
      let held = true;
      const settle = async (send: () => Promise<void>) => {
        if (!held) throw new Error("The held result was already sent.");
        held = false;
        await send();
      };
      return {
        input,
        get held() {
          return held;
        },
        release: (result) => settle(() => bridge.sendToolResult(result)),
        fail: (text) =>
          settle(() => bridge.sendToolResult({ isError: true, content: [{ type: "text", text }] })),
        cancel: (reason) =>
          settle(() => bridge.sendToolCancelled(reason === undefined ? {} : { reason })),
      };
    },
    teardown: async () => {
      await bridge.teardownResource({});
    },
    close: () => bridge.close(),
  };
}

function visibleText(el: Element): string {
  let text = "";
  for (const node of el.childNodes) {
    if (node.nodeType === 3) text += node.textContent ?? "";
    else if (node.nodeType === 1 && (node as Element).getAttribute("aria-hidden") !== "true") {
      text += visibleText(node as Element);
    }
  }
  return text;
}

/**
 * The `pending-skeleton` invariant, read from a rendered view while
 * the host holds its result (`holdResult`). It passes when the view drew a
 * skeleton (an element marked `data-view-skeleton`, as `ViewSkeleton` is)
 * whose bones are hidden from assistive technology, inside a `role="status"`
 * region whose label or text says it is loading. It also runs the
 * `no-animation` scanner over every inline style under `root` and every
 * <style> in its document, so nothing on screen loops while the view waits.
 *
 * Returns every violation, in the contract's result shape; never throws.
 */
export function checkPendingSkeleton(root: ParentNode, subject = "view"): ViewInvariantResult {
  const violations: ViewInvariantViolation[] = [];
  const add = (rule: ViewInvariantViolation["rule"], message: string) =>
    violations.push({ rule, subject, message });

  const skeletons = [...root.querySelectorAll("[data-view-skeleton]")];
  if (skeletons.length === 0) {
    add(
      "pending-skeleton",
      "the view drew no skeleton while it had its input and no result. Draw ViewSkeleton " +
        "(or an element marked data-view-skeleton) in the shape of the content.",
    );
  }
  for (const skeleton of skeletons) {
    const shape = skeleton.getAttribute("data-view-skeleton") || "skeleton";
    const bones = [...skeleton.querySelectorAll("[data-view-bone]")];
    const hidden = (el: Element) => el.closest('[aria-hidden="true"]') !== null;
    if (
      bones.length > 0
        ? !bones.every(hidden)
        : skeleton.querySelector('[aria-hidden="true"]') === null
    ) {
      add(
        "pending-skeleton",
        `the ${shape} skeleton's shapes are not aria-hidden: a screen reader would read empty boxes.`,
      );
    }
    const region = skeleton.closest(
      '[role="status"], [aria-live="polite"], [aria-live="assertive"]',
    );
    const name = region
      ? (region.getAttribute("aria-label") ?? "").trim() || visibleText(region).trim()
      : "";
    if (name === "") {
      add(
        "pending-skeleton",
        `the ${shape} skeleton has no loading announcement: put it in a role="status" region ` +
          'whose label or text says what is loading ("Loading issues").',
      );
    }
  }

  const moving: AnimationFinding[] = [];
  const styled = [
    ...((root as Element).getAttribute?.("style") != null ? [root as Element] : []),
    ...root.querySelectorAll("[style]"),
  ];
  for (const el of styled) {
    moving.push(...findCssAnimation(el.getAttribute("style") ?? "", "style attribute"));
  }
  const doc = (root as Node).ownerDocument ?? (root as Document);
  for (const sheet of doc.querySelectorAll?.("style") ?? []) {
    moving.push(...findCssAnimation(sheet.textContent ?? "", "stylesheet"));
  }
  if (moving.length > 0) {
    add(
      "no-animation",
      `something on screen animates while the view waits: ${describeAnimation(moving)}.`,
    );
  }
  return { ok: violations.length === 0, violations };
}

/** A fake host and the view's end of a linked in-memory transport, for jsdom tests. */
export function linkedFakeHost(options: FakeHostOptions = {}): {
  host: FakeHost;
  viewTransport: Transport;
} {
  const [hostTransport, viewTransport] = InMemoryTransport.createLinkedPair();
  return { host: createFakeHost(hostTransport, options), viewTransport };
}
