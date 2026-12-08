/**
 * `@ryanhelms/mcp-kit/view`: the browser half of an MCP App, for the HTML a
 * kit server serves at its `ui://` resource.
 *
 * Browser-safe: nothing here imports a Node built-in. It is not zod-free.
 * It wraps ext-apps' `App`, which imports `zod/v4` and the MCP SDK, so a view
 * needs both installed beside the kit: zod 4, or zod 3.25+ (which ships the
 * `zod/v4` subpath), and `@modelcontextprotocol/sdk`. Both are peers of the
 * kit, so the project's one copy of each is used. ext-apps' `app-with-deps`
 * build, which bundles its own zod and SDK, is not used: a second zod copy is
 * dead weight in a view and a second instance in the project.
 *
 * What it adds to `App`:
 * - stores for the tool result and the host context, for any UI library
 *   (React hooks over them live in `@ryanhelms/mcp-kit/view/react`), with the
 *   tool call's phase: waiting, pending, ready or failed;
 * - static skeleton shapes and a determinate progress bar (`./loading.ts`,
 *   drawn with the kit's own tokens), and a progressive read that
 *   takes the first page from the result and the rest through
 *   `<prefix>_view_fetch`, one page per call, with real progress;
 * - the host theming adapter: host style variables written onto
 *   the kit's token names (`tokens.css`), so the view takes the host's look;
 * - `<prefix>_view_fetch` paging with the kit cursor;
 * - `askAbout`, `selectForModel` and `openRecord`, with one outcome shape
 *   whichever form the host answers in (ext-apps 1.7.5 or the 2026-01-26 spec);
 * - a held write that outlives the SDK's 60 s request timeout;
 * - teardown that runs the view's own cleanups.
 */
import {
  App,
  PostMessageTransport,
  applyHostFonts,
  type McpUiHostContext,
  type McpUiTheme,
} from "@modelcontextprotocol/ext-apps";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  APP_CALL_DEADLINE_MS,
  HOST_STYLE_TOKEN_MAP,
  MCP_UI_STYLE_VARIABLES,
  type ViewFetchRequest,
  type ViewFetchResult,
} from "../apps/contract/index.js";
import {
  progressTree,
  renderLoadingNode,
  skeletonTree,
  type ProgressOptions,
  type SkeletonOptions,
  type SkeletonShape,
} from "./loading.js";

export {
  APP_CALL_DEADLINE_MS,
  HOST_STYLE_TOKEN_MAP,
  MCP_UI_STYLE_VARIABLES,
  VIEW_LOADING_TOKENS,
  type HostStyleVariable,
  type ViewLoadingToken,
} from "../apps/contract/index.js";
export {
  SKELETON_SHAPES,
  progressText,
  progressTree,
  renderLoadingNode,
  skeletonTree,
  treeCss,
  type LoadingNode,
  type ProgressOptions,
  type SkeletonOptions,
  type SkeletonShape,
} from "./loading.js";
export type { ViewFetchRequest, ViewFetchResult } from "../apps/contract/index.js";
export type { McpUiHostContext, McpUiTheme } from "@modelcontextprotocol/ext-apps";

/**
 * The stylesheet a view loads for the kit's tokens, in both themes. It is
 * self-contained: it defines every token under `:root` (light) and
 * `:root[data-theme="dark"]`, the selector this module sets from the host's
 * theme. Where the MCP Apps spec has a host style variable for a token, the
 * token falls back through it, so a host's look applies even before
 * `applyHostTheme` runs.
 */
export const TOKEN_STYLESHEETS = ["@ryanhelms/mcp-kit/view/tokens.css"] as const;

/** What a held write shows once the host has held it longer than the view waits. */
export const WAITING_FOR_CONFIRMATION = "Waiting for your confirmation in the chat.";
/** What a held write shows when its outcome could not be read back. */
export const OUTCOME_UNKNOWN =
  "The outcome could not be read here. The chat shows whether it was done.";

/** The SDK's request-timeout error code (`ErrorCode.RequestTimeout`). */
const REQUEST_TIMEOUT = -32001;
/** The JSON-RPC invalid-params code, which a spec-strict host answers to 1.7.5's message shape. */
const INVALID_PARAMS = -32602;
const DEFAULT_HOLD_MS = 15 * 60_000;
const DEFAULT_POLL_MS = 5_000;
const DEFAULT_POLL_FOR_MS = 30 * 60_000;
const DEFAULT_MESSAGE_BYTES = 4_096;

// ---------------------------------------------------------------------------
// Stores
// ---------------------------------------------------------------------------

/** A value that changes, in the shape React's `useSyncExternalStore` takes. */
export interface Store<T> {
  get(): T;
  subscribe(listener: () => void): () => void;
}

interface WritableStore<T> extends Store<T> {
  set(value: T): void;
}

function createStore<T>(initial: T): WritableStore<T> {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next) {
      value = next;
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

// ---------------------------------------------------------------------------
// The three states a view draws: a skeleton, an empty state, a failure
// ---------------------------------------------------------------------------

/** Loading, empty and failed are three different things to draw, never one spinner. */
export type ViewStatus = "loading" | "ready" | "empty" | "failed";

/** Which state to draw for a tool result or a pager. */
export function viewState(snapshot: { status: string }): ViewStatus {
  switch (snapshot.status) {
    case "ready":
    case "empty":
    case "failed":
      return snapshot.status;
    default:
      return "loading";
  }
}

/** The sentence to show for a failure, never an empty string. */
export function failureText(snapshot: { error?: string }): string {
  return snapshot.error && snapshot.error.trim() !== ""
    ? snapshot.error
    : "Something went wrong loading this view.";
}

/**
 * Marks an element with the state to draw, for views without React:
 * `data-view-state` for CSS, and `aria-busy` while loading so a screen reader
 * waits for the content rather than reading the skeleton.
 */
export function markViewState(element: HTMLElement, snapshot: { status: string }): ViewStatus {
  const state = viewState(snapshot);
  element.setAttribute("data-view-state", state);
  if (state === "loading") element.setAttribute("aria-busy", "true");
  else element.removeAttribute("aria-busy");
  return state;
}

/**
 * Draws a static skeleton into `container`, replacing what is there, for a
 * view without React. React views use `ViewSkeleton` from `./react`.
 */
export function renderViewSkeleton(
  container: HTMLElement,
  shape: SkeletonShape,
  options: SkeletonOptions = {},
): HTMLElement {
  const el = renderLoadingNode(skeletonTree(shape, options), container.ownerDocument);
  container.replaceChildren(el);
  return el;
}

/** Draws the status line and, with a total, the progress bar into `container`. */
export function renderViewProgress(container: HTMLElement, options: ProgressOptions): HTMLElement {
  const el = renderLoadingNode(progressTree(options), container.ownerDocument);
  container.replaceChildren(el);
  return el;
}

/**
 * Where the view's tool call is. The host mounts the view when the
 * call starts, sends its input when the arguments are complete, and its result
 * when it finishes:
 * - `waiting`: no input yet;
 * - `pending`: the input, and no result. The view draws its skeleton;
 * - `ready`: a result (`status` says whether it is ready or empty);
 * - `failed`: an error result, a cancelled call, or no handshake.
 */
export type ToolPhase = "waiting" | "pending" | "ready" | "failed";

function isEmptyData(data: unknown, rowsKey: string): boolean {
  if (data === undefined || data === null) return true;
  if (Array.isArray(data)) return data.length === 0;
  if (typeof data === "object") {
    const rows = (data as Record<string, unknown>)[rowsKey];
    if (Array.isArray(rows)) return rows.length === 0;
    return Object.keys(data).length === 0;
  }
  return false;
}

function textOf(result: { content?: unknown } | undefined): string {
  const content = Array.isArray(result?.content) ? result.content : [];
  return content
    .filter((b): b is { type: "text"; text: string } => (b as { type?: unknown })?.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message.replace(/^MCP error -?\d+: /, "");
  return String(err);
}

function errorCode(err: unknown): number | undefined {
  const code = (err as { code?: unknown } | undefined)?.code;
  return typeof code === "number" ? code : undefined;
}

// ---------------------------------------------------------------------------
// Host theming (Adapter)
// ---------------------------------------------------------------------------

const SPEC_VARIABLES: ReadonlySet<string> = new Set(MCP_UI_STYLE_VARIABLES);

/**
 * Applies a host context's theme, style variables and fonts to `root`.
 *
 * Only the spec's own variable names are written, and only string values:
 * whatever else a host sends is ignored, never forwarded. Each one is set
 * under its spec name and under every token name `HOST_STYLE_TOKEN_MAP` gives
 * it. A name set last time and not this time is removed, so the token's own
 * value comes back when a host stops sending it. Returns the names it set,
 * to pass back next time.
 */
export function applyHostTheme(
  context: McpUiHostContext | undefined,
  root: HTMLElement = document.documentElement,
  previous: ReadonlySet<string> = new Set(),
): Set<string> {
  const theme: McpUiTheme | undefined = context?.theme;
  if (theme === "light" || theme === "dark") {
    root.setAttribute("data-theme", theme);
    root.style.colorScheme = theme;
  }
  const set = new Set<string>();
  const variables = (context?.styles?.variables ?? {}) as Record<string, unknown>;
  for (const [name, value] of Object.entries(variables)) {
    if (!SPEC_VARIABLES.has(name) || typeof value !== "string" || value === "") continue;
    const targets = [
      name,
      ...((HOST_STYLE_TOKEN_MAP as Record<string, readonly string[]>)[name] ?? []),
    ];
    for (const target of targets) {
      root.style.setProperty(target, value);
      set.add(target);
    }
  }
  for (const name of previous) if (!set.has(name)) root.style.removeProperty(name);
  const fonts = context?.styles?.css?.fonts;
  if (typeof fonts === "string" && fonts !== "") applyHostFonts(fonts);
  return set;
}

// ---------------------------------------------------------------------------
// Outcomes: one shape for every answer a host can give
// ---------------------------------------------------------------------------

export type Outcome = { ok: true } | { ok: false; error: string };

/** ext-apps 1.7.5 answers a refusal with `{ isError: true }`; the spec with a JSON-RPC error. */
async function outcome(
  run: () => Promise<{ isError?: boolean } | undefined>,
  refused: string,
): Promise<Outcome> {
  try {
    const result = await run();
    return result?.isError === true ? { ok: false, error: refused } : { ok: true };
  } catch (err) {
    return { ok: false, error: errorText(err) || refused };
  }
}

/**
 * Sends a `ui/message` as ext-apps 1.7.5 does (content as an array of blocks)
 * and, if the host refuses that shape as invalid params, once more in the
 * 2026-01-26 spec's shape (content as one object). Correction 9.
 */
export async function sendUserMessage(
  app: Pick<App, "sendMessage">,
  text: string,
): Promise<Outcome> {
  const refused = "The host did not accept the message.";
  try {
    const result = await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
    return result?.isError === true ? { ok: false, error: refused } : { ok: true };
  } catch (err) {
    if (errorCode(err) !== INVALID_PARAMS) return { ok: false, error: errorText(err) || refused };
    return outcome(
      () =>
        app.sendMessage({
          role: "user",
          content: { type: "text", text } as never,
        }),
      refused,
    );
  }
}

function cutToBytes(text: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= maxBytes) return text;
  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (encoder.encode(chars.slice(0, mid).join("") + "…").length <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return chars.slice(0, lo).join("") + "…";
}

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

export interface ToolResultSnapshot {
  /** What to draw: `loading` covers both the waiting and the pending phase. */
  status: "loading" | "ready" | "empty" | "failed";
  /** Where the tool call is: waiting, pending, ready or failed. */
  phase: ToolPhase;
  /** The arguments the model called the view's tool with. */
  input?: Record<string, unknown>;
  /** `structuredContent`: the data the view draws. */
  data?: unknown;
  /** The text the model read. */
  summary?: string;
  /** True when the server's UI budget cut rows; `nextCursor` reaches them. */
  truncated?: boolean;
  nextCursor?: string;
  error?: string;
  result?: CallToolResult;
}

export interface ConnectViewOptions {
  name: string;
  version: string;
  /** The server's tool prefix, for `<prefix>_view_fetch`. */
  prefix?: string;
  /** The view's model tool name, which `view_fetch` checks endpoints against. */
  view?: string;
  /** Defaults to a PostMessageTransport to `window.parent`. */
  transport?: Transport;
  /** Report the view's size to the host. Default true. */
  autoResize?: boolean;
  /** Apply the host's theme and style variables. Default true. */
  theme?: boolean;
  /** Where theme variables are written. Default `document.documentElement`. */
  root?: HTMLElement;
  /** Which data property holds the rows, to tell empty from ready. Default "rows". */
  rowsKey?: string;
}

export interface PagerSnapshot {
  status: "idle" | "loading" | "ready" | "empty" | "failed";
  rows: unknown[];
  /** True while a further page is loading; `status` stays "ready". */
  loadingMore: boolean;
  hasMore: boolean;
  total?: number;
  error?: string;
}

export interface PagerOptions {
  /**
   * Builds the args for the vendor's next page from its own token
   * (`upstreamNextCursor`), once the kit cursor has nothing left. Without it,
   * paging stops at the end of the first upstream page.
   */
  nextArgs?: (upstreamNextCursor: string, args: Record<string, unknown>) => Record<string, unknown>;
  /**
   * Where the pager puts the vendor's next-page token itself when
   * `nextArgs` is not given. `"follow"` puts it where the answer says
   * (`upstreamCursorParam` in `upstreamCursorIn`, which view_fetch reports for
   * an op with a paginator or cursorPagingParams); an object names it. A body
   * placement sends the token in `body` beside the first page's body, so a
   * POST read that pages in its body (Notion's `start_cursor`) reaches its
   * next page. Default: neither, and paging stops at the end of the first
   * upstream page, as before.
   */
  upstreamCursor?: "follow" | UpstreamCursorPlacement;
  /**
   * The first page, from the tool result. `start()` shows it
   * without a call, and `loadMore()` continues from its cursor; `refetch()`
   * asks view_fetch for the first page instead. Default: `start()` fetches.
   */
  firstPage?: FirstPage;
  /**
   * Each page's request timeout, passed to the SDK. A page that
   * does not answer in time fails (a further page keeps the rows shown).
   * Default none: the SDK's own 60 s, as before. `APP_CALL_DEADLINE_MS`
   * (12 s) is the host's bound on one app call.
   */
  pageTimeoutMs?: number;
}

/** The parameter that takes the vendor's cursor, and where it goes. */
export interface UpstreamCursorPlacement {
  param: string;
  in: "args" | "body";
}

export interface ViewPager {
  store: Store<PagerSnapshot>;
  /**
   * Loads the first page, discarding any rows already loaded. With
   * `firstPage`, shows that page without a call.
   */
  start(): Promise<void>;
  /** Loads the first page through view_fetch, even with `firstPage`. */
  refetch(): Promise<void>;
  /** Loads the next page, if there is one. */
  loadMore(): Promise<void>;
}

export type FetchRequest = Omit<ViewFetchRequest, "view" | "cursor" | "args"> & {
  args?: Record<string, unknown>;
  /** A context argument the server declared, such as project_id. */
  [context: string]: unknown;
};

/** The first page of a progressive read: what the tool result already carries. */
export interface FirstPage {
  rows: readonly unknown[];
  /** How many rows there are in all, when the result says. */
  total?: number | undefined;
  /** The kit cursor from the result's `_meta.nextCursor`: the rest of the first upstream page. */
  cursor?: string | undefined;
  /** The vendor's own next-page token from the result's data, handed to `nextArgs`. */
  upstreamNextCursor?: string | undefined;
  /** Where that token goes, for a pager with `upstreamCursor: "follow"`. */
  upstreamCursorParam?: string | undefined;
  upstreamCursorIn?: "args" | "body" | undefined;
}

export interface ProgressiveOptions {
  /** Builds the args for the vendor's next page from its token, as for `pager`. */
  nextArgs?: (upstreamNextCursor: string, args: Record<string, unknown>) => Record<string, unknown>;
  /**
   * Each page's request timeout. Default `APP_CALL_DEADLINE_MS` (12 s), the
   * host's bound on one app call: a page that will not come fails there
   * rather than at the SDK's 60 s.
   */
  pageTimeoutMs?: number;
  /** Stop after this many pages, the first included, and report the read as stopped. Default 50. */
  maxPages?: number;
}

export interface ProgressiveSnapshot {
  /** `reading` while a page is due; `done` at the end (or at maxPages); `failed` when a page failed. */
  status: "reading" | "done" | "failed";
  /** Every row read so far, in order. */
  rows: unknown[];
  /** How many rows have been read, the first page's included. */
  done: number;
  /** How many there are in all, when the result or a page said; never a guess. */
  total?: number;
  /** Pages read, the first included. */
  pages: number;
  /** True while another page is due, or would be after a failure or a stop. */
  hasMore: boolean;
  /** Rows in the last page read: how many skeleton rows the next page needs. */
  pageSize: number;
  /** True when the read stopped at maxPages, or was stopped, with pages left. */
  stopped?: boolean;
  error?: string;
}

export interface ProgressiveRead {
  store: Store<ProgressiveSnapshot>;
  /** The request timeout each page call passes to the SDK. */
  timeoutMs: number;
  /** Starts reading, or resumes after `stop()`. A second call while reading does nothing. */
  start(): Promise<void>;
  /** Reads no further page once the one in flight lands. `start()` resumes. */
  stop(): void;
  /** After a failed page: reads that page again, then the rest. */
  retry(): Promise<void>;
}

const DEFAULT_MAX_PAGES = 50;

export type HeldWriteStatus = "pending" | "waiting" | "done" | "notDone" | "unknown";

export interface HeldWriteSnapshot {
  status: HeldWriteStatus;
  message?: string;
  result?: CallToolResult;
}

/** What a stored outcome says, once the host has recorded it. */
export interface HeldOutcome {
  done: boolean;
  message?: string;
}

export interface HeldWriteOptions {
  /**
   * How long the request may stay open while the person decides. Passed to
   * the SDK as the request timeout, which is 60 s by default. Default 15 minutes.
   */
  holdMs?: number;
  /** Reads the stored outcome once the request has timed out. Return undefined while unknown. */
  readOutcome?: () => Promise<HeldOutcome | undefined>;
  pollMs?: number;
  /** How long to keep reading before showing OUTCOME_UNKNOWN. Default 30 minutes. */
  pollForMs?: number;
}

export interface HeldWrite {
  store: Store<HeldWriteSnapshot>;
  /** Resolves once the request has an answer or has timed out into "waiting". */
  settled: Promise<void>;
  /** The request timeout passed to the SDK. */
  timeoutMs: number;
  /** Reads the stored outcome once more, now. */
  checkAgain(): Promise<void>;
}

export interface ConnectedView {
  app: App;
  /** Resolves once `ui/initialize` has completed and the host's theme is applied. */
  ready: Promise<void>;
  toolResult: Store<ToolResultSnapshot>;
  hostContext: Store<McpUiHostContext | undefined>;
  /** True after the host tore the view down or `close()` ran. */
  readonly closed: boolean;
  /** Calls a server tool through the host. Throws on a JSON-RPC error, as `App` does. */
  callTool(
    name: string,
    args?: Record<string, unknown>,
    options?: RequestOptions,
  ): Promise<CallToolResult>;
  /** One `<prefix>_view_fetch` call. Throws with the tool's own text when it fails. */
  fetch(
    request: FetchRequest & { cursor?: string },
    options?: RequestOptions,
  ): Promise<ViewFetchResult>;
  pager(request: FetchRequest, options?: PagerOptions): ViewPager;
  /**
   * Reads every page after the first: the first comes from the tool
   * result, the rest through `<prefix>_view_fetch`, one page per call, in
   * order, each bounded by `pageTimeoutMs`. Rows append as pages land, and
   * `done` and `total` are real counts. `request` names the endpoint, the
   * context and the first page's args, for the vendor's next pages. Call
   * `start()` to begin.
   */
  progressive(
    first: FirstPage,
    request: FetchRequest,
    options?: ProgressiveOptions,
  ): ProgressiveRead;
  /** Puts a question about one record into the chat as the person's message. */
  askAbout(record: unknown, options?: { question?: string; maxBytes?: number }): Promise<Outcome>;
  /** Tells the model what the person has selected, without sending a message. */
  selectForModel(
    record: unknown,
    options?: { summary?: string; maxBytes?: number },
  ): Promise<Outcome>;
  /** Opens a web link through the host. Anything other than http(s) is refused here. */
  openRecord(url: string): Promise<Outcome>;
  /** Calls a write the host holds for the person's confirmation. */
  heldWrite(name: string, args?: Record<string, unknown>, options?: HeldWriteOptions): HeldWrite;
  /** Runs at teardown, or at close. Returns a function that removes it. */
  onTeardown(cleanup: () => void | Promise<void>): () => void;
  close(): Promise<void>;
}

const CLOSED = "The view was closed.";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Connects a view to its host. Handlers for the one-shot tool notifications
 * are set before `connect()`, as ext-apps requires, so a result the host sends
 * straight after initialisation is never missed.
 */
export function connectView(options: ConnectViewOptions): ConnectedView {
  const rowsKey = options.rowsKey ?? "rows";
  const root =
    options.root ?? (typeof document === "undefined" ? undefined : document.documentElement);
  const app = new App(
    { name: options.name, version: options.version },
    {},
    { autoResize: options.autoResize ?? true },
  );
  const toolResult = createStore<ToolResultSnapshot>({ status: "loading", phase: "waiting" });
  const hostContext = createStore<McpUiHostContext | undefined>(undefined);
  const cleanups = new Set<() => void | Promise<void>>();
  let closed = false;
  let themed: Set<string> = new Set();

  const retheme = () => {
    const context = app.getHostContext();
    hostContext.set(context);
    if (options.theme !== false && root) themed = applyHostTheme(context, root, themed);
  };

  // Listeners, not the deprecated on* setters, and all added before
  // connect(): ext-apps delivers the one-shot tool notifications only to
  // handlers that exist when they arrive.
  app.addEventListener("toolinput", (params) => {
    const current = toolResult.get();
    // Input after the result (a host may send both at once) keeps the result's phase.
    const phase = current.phase === "waiting" ? "pending" : current.phase;
    toolResult.set({ ...current, phase, input: params.arguments ?? {} });
  });
  app.addEventListener("toolresult", (result) => {
    const base = { input: toolResult.get().input, result };
    const summary = textOf(result);
    if (result.isError === true) {
      toolResult.set({
        ...base,
        status: "failed",
        phase: "failed",
        summary,
        error: summary || "The tool failed.",
      });
      return;
    }
    const meta = (result._meta ?? {}) as Record<string, unknown>;
    const data = result.structuredContent;
    toolResult.set({
      ...base,
      status: isEmptyData(data, rowsKey) ? "empty" : "ready",
      phase: "ready",
      data,
      summary,
      ...(meta.truncated === true ? { truncated: true } : {}),
      ...(typeof meta.nextCursor === "string" ? { nextCursor: meta.nextCursor } : {}),
    });
  });
  app.addEventListener("toolcancelled", (params) => {
    toolResult.set({
      ...toolResult.get(),
      status: "failed",
      phase: "failed",
      error: params.reason
        ? `The tool call was cancelled: ${params.reason}`
        : "The tool call was cancelled.",
    });
  });
  app.addEventListener("hostcontextchanged", () => retheme());

  const runCleanups = async () => {
    if (closed) return;
    closed = true;
    for (const cleanup of [...cleanups]) {
      try {
        await cleanup();
      } catch {
        // One failing cleanup must not stop the others.
      }
    }
    cleanups.clear();
  };
  app.onteardown = async () => {
    await runCleanups();
    return {};
  };

  const transport = options.transport ?? new PostMessageTransport(window.parent, window.parent);
  const ready = app.connect(transport).then(retheme, (err: unknown) => {
    // Without this the view would draw its skeleton for ever. ext-apps 1.7.5
    // fails the handshake on host context it does not accept, such as a style
    // variable outside the spec.
    toolResult.set({
      ...toolResult.get(),
      status: "failed",
      phase: "failed",
      error: `The view could not connect to the host: ${errorText(err)}`,
    });
    throw err;
  });

  const callTool: ConnectedView["callTool"] = async (name, args = {}, requestOptions) => {
    if (closed) throw new Error(CLOSED);
    return app.callServerTool({ name, arguments: args }, requestOptions);
  };

  const fetchTool = () => {
    if (!options.prefix || !options.view) {
      throw new Error("connectView needs prefix and view to call <prefix>_view_fetch.");
    }
    return `${options.prefix}_view_fetch`;
  };

  const fetchOnce: ConnectedView["fetch"] = async (request, requestOptions) => {
    const name = fetchTool();
    const result = await callTool(name, { view: options.view, ...request }, requestOptions);
    if (result.isError === true) throw new Error(textOf(result) || `${name} failed.`);
    return result.structuredContent as unknown as ViewFetchResult;
  };

  const progressive: ConnectedView["progressive"] = (first, request, readOptions = {}) => {
    const { nextArgs } = readOptions;
    const timeoutMs = readOptions.pageTimeoutMs ?? APP_CALL_DEADLINE_MS;
    const maxPages = Math.max(1, readOptions.maxPages ?? DEFAULT_MAX_PAGES);
    type Next = FetchRequest & { cursor?: string };
    const vendorPage = (token: string, args: Record<string, unknown>): Next | undefined =>
      nextArgs ? { ...request, args: nextArgs(token, args) } : undefined;

    // The args of the upstream page being read: a kit cursor carries them,
    // and nextArgs builds the vendor's next page from them.
    let pageArgs: Record<string, unknown> = request.args ?? {};
    let next: Next | undefined = first.cursor
      ? { cursor: first.cursor }
      : first.upstreamNextCursor
        ? vendorPage(first.upstreamNextCursor, pageArgs)
        : undefined;
    const rows = [...first.rows];
    const store = createStore<ProgressiveSnapshot>({
      status: next ? "reading" : "done",
      rows: [...rows],
      done: rows.length,
      ...(first.total !== undefined ? { total: first.total } : {}),
      pages: 1,
      hasMore: next !== undefined,
      pageSize: rows.length,
    });
    let running: Promise<void> | undefined;
    let paused = false;

    const loop = async () => {
      while (next && !paused) {
        const current = store.get();
        if (closed) {
          store.set({ ...current, status: "failed", error: CLOSED });
          return;
        }
        if (current.pages >= maxPages) {
          store.set({ ...current, status: "done", stopped: true });
          return;
        }
        const req: Next = next;
        try {
          // One page per call, never the whole set: each answer is cut to the
          // view's UI budget by the server, and bounded in time here.
          const page = await fetchOnce(req, { timeout: timeoutMs });
          if (req.cursor === undefined) pageArgs = req.args ?? {};
          const got = Array.isArray(page.data) ? page.data : page.data == null ? [] : [page.data];
          rows.push(...got);
          next = page.nextCursor
            ? { cursor: page.nextCursor }
            : page.upstreamNextCursor
              ? vendorPage(page.upstreamNextCursor, pageArgs)
              : undefined;
          const total = page.total ?? current.total;
          store.set({
            status: next ? "reading" : "done",
            rows: [...rows],
            done: rows.length,
            ...(total !== undefined ? { total } : {}),
            pages: current.pages + 1,
            hasMore: next !== undefined,
            pageSize: got.length,
          });
        } catch (err) {
          // The rows read so far stay; the page that failed is read again on retry.
          store.set({ ...store.get(), status: "failed", hasMore: true, error: errorText(err) });
          return;
        }
      }
      if (paused && next) store.set({ ...store.get(), status: "done", stopped: true });
      // Read to the end: nothing is left for teardown to stop.
      if (!next) cleanups.delete(stop);
    };

    const start = () => {
      paused = false;
      const s = store.get();
      if (s.status === "failed" || !next) return running ?? Promise.resolve();
      if (s.stopped) {
        const { stopped: _stopped, ...rest } = s;
        store.set({ ...rest, status: "reading" });
      }
      running ??= loop().finally(() => {
        running = undefined;
      });
      return running;
    };

    const stop = () => {
      paused = true;
    };
    cleanups.add(stop);

    return {
      store,
      timeoutMs,
      start,
      stop,
      async retry() {
        const s = store.get();
        if (s.status !== "failed" || closed) return;
        const { error: _error, ...rest } = s;
        store.set({ ...rest, status: "reading" });
        await start();
      },
    };
  };

  const pager: ConnectedView["pager"] = (request, pagerOptions = {}) => {
    const store = createStore<PagerSnapshot>({
      status: "idle",
      rows: [],
      loadingMore: false,
      hasMore: false,
    });
    type Next = FetchRequest & { cursor?: string };
    let next: Next | undefined;
    // The args (and body) of the last upstream page asked for; a kit cursor keeps them.
    let pageArgs: Record<string, unknown> = request.args ?? {};
    let pageBody: unknown = request.body;
    let generation = 0;

    // The vendor's next page, from its token: nextArgs first, then a placement.
    const vendorPage = (
      token: string | undefined,
      param: string | undefined,
      where: "args" | "body" | undefined,
    ): Next | undefined => {
      if (!token) return undefined;
      if (pagerOptions.nextArgs)
        return { ...request, args: pagerOptions.nextArgs(token, pageArgs) };
      const chosen = pagerOptions.upstreamCursor;
      const place: UpstreamCursorPlacement | undefined =
        chosen === "follow" ? (param && where ? { param, in: where } : undefined) : chosen;
      if (!place) return undefined;
      const args =
        request.args === undefined && Object.keys(pageArgs).length === 0 ? {} : { args: pageArgs };
      if (place.in === "body") {
        const body = isRecord(pageBody) ? pageBody : {};
        return { ...request, ...args, body: { ...body, [place.param]: token } };
      }
      return { ...request, args: { ...pageArgs, [place.param]: token } };
    };

    const nextOf = (page: {
      nextCursor?: string | undefined;
      upstreamNextCursor?: string | undefined;
      upstreamCursorParam?: string | undefined;
      upstreamCursorIn?: "args" | "body" | undefined;
    }): Next | undefined =>
      page.nextCursor
        ? { cursor: page.nextCursor }
        : vendorPage(page.upstreamNextCursor, page.upstreamCursorParam, page.upstreamCursorIn);

    const load = async (req: Next, append: boolean) => {
      const mine = ++generation;
      if (closed) {
        store.set({ ...store.get(), status: "failed", loadingMore: false, error: CLOSED });
        return;
      }
      const before = store.get();
      store.set(
        append
          ? { ...before, loadingMore: true }
          : { status: "loading", rows: [], loadingMore: false, hasMore: false },
      );
      try {
        const page = await fetchOnce(
          req,
          pagerOptions.pageTimeoutMs !== undefined
            ? { timeout: pagerOptions.pageTimeoutMs }
            : undefined,
        );
        if (mine !== generation) return;
        if (req.cursor === undefined) {
          pageArgs = req.args ?? {};
          pageBody = req.body;
        }
        const rows = Array.isArray(page.data) ? page.data : page.data == null ? [] : [page.data];
        const all = append ? [...before.rows, ...rows] : rows;
        next = nextOf(page);
        const total = page.total ?? (append ? before.total : undefined);
        store.set({
          status: all.length === 0 ? "empty" : "ready",
          rows: all,
          loadingMore: false,
          hasMore: next !== undefined,
          ...(total !== undefined ? { total } : {}),
        });
      } catch (err) {
        if (mine !== generation) return;
        // A failed further page keeps the rows already shown.
        store.set({
          ...store.get(),
          status: append && before.rows.length > 0 ? "ready" : "failed",
          loadingMore: false,
          error: errorText(err),
        });
      }
    };

    const refetch = () => {
      next = undefined;
      return load(request, false);
    };

    return {
      store,
      start: async () => {
        const first = pagerOptions.firstPage;
        if (!first) return refetch();
        // The tool result already carries the first page: show it, no call.
        generation += 1;
        pageArgs = request.args ?? {};
        pageBody = request.body;
        next = first.cursor
          ? { cursor: first.cursor }
          : vendorPage(first.upstreamNextCursor, first.upstreamCursorParam, first.upstreamCursorIn);
        const rows = [...first.rows];
        store.set({
          status: rows.length === 0 ? "empty" : "ready",
          rows,
          loadingMore: false,
          hasMore: next !== undefined,
          ...(first.total !== undefined ? { total: first.total } : {}),
        });
      },
      refetch,
      async loadMore() {
        if (!next || store.get().loadingMore) return;
        await load(next, true);
      },
    };
  };

  let messageInFlight = false;
  const askAbout: ConnectedView["askAbout"] = async (record, askOptions = {}) => {
    if (closed) return { ok: false, error: CLOSED };
    if (messageInFlight)
      return { ok: false, error: "A message is already on its way to the chat." };
    messageInFlight = true;
    try {
      const question = askOptions.question ?? "Tell me about this record.";
      const text = cutToBytes(
        `${question}\n\n${JSON.stringify(record)}`,
        askOptions.maxBytes ?? DEFAULT_MESSAGE_BYTES,
      );
      return await sendUserMessage(app, text);
    } finally {
      messageInFlight = false;
    }
  };

  const selectForModel: ConnectedView["selectForModel"] = async (record, selectOptions = {}) => {
    if (closed) return { ok: false, error: CLOSED };
    const maxBytes = selectOptions.maxBytes ?? DEFAULT_MESSAGE_BYTES;
    const summary = cutToBytes(
      selectOptions.summary ?? `Selected in the view: ${JSON.stringify(record)}`,
      maxBytes,
    );
    return outcome(
      () =>
        app.updateModelContext({
          content: [{ type: "text", text: summary }],
          structuredContent: { selection: record as Record<string, unknown> },
        }) as Promise<{ isError?: boolean }>,
      "The host did not accept the selection.",
    );
  };

  const openRecord: ConnectedView["openRecord"] = async (url) => {
    if (closed) return { ok: false, error: CLOSED };
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, error: "That is not a link." };
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return { ok: false, error: "Only web links can be opened." };
    }
    return outcome(() => app.openLink({ url: parsed.href }), "The host did not open the link.");
  };

  const heldWrite: ConnectedView["heldWrite"] = (name, args = {}, heldOptions = {}) => {
    const holdMs = heldOptions.holdMs ?? DEFAULT_HOLD_MS;
    const pollMs = heldOptions.pollMs ?? DEFAULT_POLL_MS;
    const pollForMs = heldOptions.pollForMs ?? DEFAULT_POLL_FOR_MS;
    const store = createStore<HeldWriteSnapshot>({ status: "pending" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pollUntil = 0;

    const stopPolling = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    };
    const removeCleanup = (() => {
      cleanups.add(stopPolling);
      return () => cleanups.delete(stopPolling);
    })();

    const read = async () => {
      if (!heldOptions.readOutcome || store.get().status !== "waiting") return;
      try {
        const stored = await heldOptions.readOutcome();
        if (stored && store.get().status === "waiting") {
          stopPolling();
          removeCleanup();
          store.set({
            status: stored.done ? "done" : "notDone",
            ...(stored.message ? { message: stored.message } : {}),
          });
        }
      } catch {
        // Keep waiting: the next read may succeed.
      }
    };

    const schedule = () => {
      if (closed || store.get().status !== "waiting" || !heldOptions.readOutcome) return;
      if (Date.now() >= pollUntil) {
        store.set({ status: "unknown", message: OUTCOME_UNKNOWN });
        removeCleanup();
        return;
      }
      timer = setTimeout(() => {
        void read().then(schedule);
      }, pollMs);
    };

    const settled = (async () => {
      try {
        const result = await callTool(name, args, { timeout: holdMs });
        removeCleanup();
        store.set(
          result.isError === true
            ? { status: "notDone", message: textOf(result) || "The write was not done.", result }
            : { status: "done", ...(textOf(result) ? { message: textOf(result) } : {}), result },
        );
      } catch (err) {
        if (errorCode(err) === REQUEST_TIMEOUT) {
          store.set({ status: "waiting", message: WAITING_FOR_CONFIRMATION });
          pollUntil = Date.now() + pollForMs;
          schedule();
          return;
        }
        removeCleanup();
        store.set({ status: "notDone", message: errorText(err) });
      }
    })();

    return { store, settled, timeoutMs: holdMs, checkAgain: read };
  };

  return {
    app,
    ready,
    toolResult,
    hostContext,
    get closed() {
      return closed;
    },
    callTool,
    fetch: fetchOnce,
    pager,
    progressive,
    askAbout,
    selectForModel,
    openRecord,
    heldWrite,
    onTeardown(cleanup) {
      cleanups.add(cleanup);
      return () => cleanups.delete(cleanup);
    },
    async close() {
      await runCleanups();
      await app.close();
    },
  };
}
