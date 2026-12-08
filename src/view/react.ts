/**
 * `@ryanhelms/mcp-kit/view/react`: React hooks over `connectView`'s stores.
 *
 * Kept apart from `@ryanhelms/mcp-kit/view` so a view without React pays
 * nothing for them. The view project installs react itself, and the build keeps
 * it external, so the hooks use that one copy. Create the view once, outside
 * React, and hand it to `ViewProvider`: creating it inside a component would
 * connect twice under StrictMode, and the host would see two handshakes.
 *
 * ```tsx
 * const view = connectView({ name: "issue-board", version: "1.0.0", prefix: "acme", view: "acme_issue_board" });
 * createRoot(el).render(<ViewProvider view={view}><Board /></ViewProvider>);
 * ```
 */
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type {
  ConnectedView,
  FetchRequest,
  FirstPage,
  HeldWriteOptions,
  HeldWriteSnapshot,
  McpUiHostContext,
  PagerOptions,
  PagerSnapshot,
  ProgressiveOptions,
  ProgressiveSnapshot,
  Store,
  ToolResultSnapshot,
} from "./index.js";
import {
  progressText,
  progressTree,
  skeletonTree,
  type LoadingNode,
  type ProgressOptions,
  type SkeletonOptions,
  type SkeletonShape,
} from "./loading.js";

const ViewContext = createContext<ConnectedView | null>(null);

export function ViewProvider(props: { view: ConnectedView; children?: ReactNode }) {
  return createElement(ViewContext.Provider, { value: props.view }, props.children);
}

/** The view from the nearest ViewProvider. */
export function useConnectedView(): ConnectedView {
  const view = useContext(ViewContext);
  if (!view)
    throw new Error("A @ryanhelms/mcp-kit/view/react hook must be used inside <ViewProvider>.");
  return view;
}

/** Subscribes a component to any kit store. */
export function useStore<T>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

/**
 * The tool result: `status` (loading, ready, empty or failed) with the data
 * and the summary, and `phase` (waiting, pending, ready or failed). Draw a
 * skeleton while the phase is waiting or pending.
 */
export function useToolResult(): ToolResultSnapshot {
  return useStore(useConnectedView().toolResult);
}

function renderNode(node: LoadingNode, key?: number): ReactNode {
  return createElement(
    node.tag,
    { key, ...node.attrs, style: node.style },
    node.text,
    ...(node.children ?? []).map((child, i) => renderNode(child, i)),
  );
}

/**
 * A static skeleton in the shape of the content that is coming: `table`,
 * `board`, `calendar`, `cards` or `detail`. The bones are aria-hidden; the
 * region says "Loading" (or `label`) to a screen reader. Drawn by
 * `./loading.ts`.
 */
export function ViewSkeleton(props: SkeletonOptions & { shape?: SkeletonShape }) {
  const { shape = "table", ...options } = props;
  return renderNode(skeletonTree(shape, options));
}

/**
 * The status line ("Read 200 of 1,088") and, when the total is known, a
 * determinate bar. Never an indeterminate bar: without a total, the line only.
 */
export function ViewProgress(props: ProgressOptions) {
  return renderNode(progressTree(props));
}

export interface ProgressivePagesOptions extends ProgressiveOptions {
  /**
   * The endpoint (and any context argument) the rest is read from, with the
   * first page's args, which `nextArgs` builds the next page's from.
   */
  request: FetchRequest;
  /**
   * The first page, from the tool result. Default: the rows at
   * `data[rowsKey]`, `data.total` when it is a number, and the kit cursor from
   * the result's `_meta.nextCursor`. Return the vendor's own next-page token
   * as `upstreamNextCursor` when the data carries one.
   */
  firstPage?: (result: ToolResultSnapshot) => FirstPage | undefined;
  /** For the default firstPage. Default "rows". */
  rowsKey?: string;
  /** Default true. */
  enabled?: boolean;
  /** For the progress text. Default "en-US". */
  locale?: string;
}

export interface ProgressivePagesState<Row = unknown> {
  /**
   * `waiting` until the tool result arrives, then `reading` while pages are
   * due, `done`, or `failed` (the tool call, or a page).
   */
  status: "waiting" | "reading" | "done" | "failed";
  /** Every row read so far: the first page's, then each page's as it lands. */
  rows: Row[];
  /** Rows read so far. */
  done: number;
  /** Rows in all, when the result or a page said. Without it there is no bar. */
  total?: number;
  pages: number;
  hasMore: boolean;
  /** Skeleton rows to draw under the rows for the page still to come: 0 unless reading. */
  pendingRows: number;
  /** "Read 200 of 1,088", or "Read 200" while the total is unknown. */
  progressText: string;
  stopped?: boolean;
  error?: string;
  /** After a failed page: reads it again, then the rest. */
  retry(): Promise<void>;
}

function defaultFirstPage(rowsKey: string) {
  return (result: ToolResultSnapshot): FirstPage | undefined => {
    const data = result.data as Record<string, unknown> | undefined;
    const rows = data?.[rowsKey];
    if (!Array.isArray(rows)) return undefined;
    return {
      rows,
      ...(typeof data?.total === "number" ? { total: data.total } : {}),
      ...(result.nextCursor ? { cursor: result.nextCursor } : {}),
    };
  };
}

const NO_READ: ProgressiveSnapshot = {
  status: "done",
  rows: [],
  done: 0,
  pages: 0,
  hasMore: false,
  pageSize: 0,
};

/**
 * A progressive read: the first page from the tool result, then
 * every further page through `<prefix>_view_fetch`, one page per call, each
 * bounded by the host's 12 s app-call deadline. Rows append as pages
 * land, and `done` and `total` are real counts for a determinate bar. A failed
 * page shows the failed state, keeps the rows already read, and `retry`
 * reads it again. Starts when the result arrives; stops on unmount.
 */
export function useProgressivePages<Row = unknown>(
  options: ProgressivePagesOptions,
): ProgressivePagesState<Row> {
  const view = useConnectedView();
  const result = useToolResult();
  const { request, enabled = true, rowsKey = "rows", locale } = options;
  const firstPage = options.firstPage ?? defaultFirstPage(rowsKey);
  const key = JSON.stringify(request);
  const ready = result.phase === "ready" && result.status === "ready";
  // A new read only when the result or the request's value changes, not per render.
  const read = useMemo(() => {
    if (!enabled || !ready) return undefined;
    const first = firstPage(result);
    if (!first) return undefined;
    return view.progressive(first, request, {
      ...(options.nextArgs ? { nextArgs: options.nextArgs } : {}),
      ...(options.pageTimeoutMs !== undefined ? { pageTimeoutMs: options.pageTimeoutMs } : {}),
      ...(options.maxPages !== undefined ? { maxPages: options.maxPages } : {}),
    });
  }, [view, result.result, key, enabled, ready]);
  useEffect(() => {
    if (!read) return;
    void read.start();
    return () => read.stop();
  }, [read]);
  const snapshot = useSyncExternalStore(
    read?.store.subscribe ?? noSubscribe,
    () => read?.store.get() ?? NO_READ,
    () => read?.store.get() ?? NO_READ,
  );
  return useMemo(() => {
    const status: ProgressivePagesState["status"] =
      result.phase === "failed"
        ? "failed"
        : !ready
          ? result.phase === "ready"
            ? "done"
            : "waiting"
          : snapshot.status;
    const reading = status === "reading";
    const remaining =
      snapshot.total !== undefined ? Math.max(0, snapshot.total - snapshot.done) : undefined;
    const perPage = Math.max(1, snapshot.pageSize || 3);
    return {
      status,
      rows: snapshot.rows as Row[],
      done: snapshot.done,
      ...(snapshot.total !== undefined ? { total: snapshot.total } : {}),
      pages: snapshot.pages,
      hasMore: snapshot.hasMore,
      pendingRows: reading ? Math.min(8, perPage, remaining ?? perPage) : 0,
      progressText: progressText({
        done: snapshot.done,
        total: snapshot.total,
        ...(locale ? { locale } : {}),
      }),
      ...(snapshot.stopped ? { stopped: true } : {}),
      ...(status === "failed"
        ? { error: snapshot.error ?? result.error ?? "Something went wrong loading this view." }
        : {}),
      retry: read ? read.retry : async () => {},
    };
  }, [snapshot, read, result.phase, result.error, ready, locale]);
}

/** The host context: theme, display mode, locale and the rest. */
export function useHostContext(): McpUiHostContext | undefined {
  return useStore(useConnectedView().hostContext);
}

export type ViewFetchState = PagerSnapshot & {
  loadMore(): Promise<void>;
  reload(): Promise<void>;
};

/**
 * Pages one declared endpoint through `<prefix>_view_fetch`. It loads on mount
 * and again whenever the request changes (compared by value). Pass
 * `enabled: false` to wait, for example until a selection exists.
 */
export function useViewFetch(
  request: FetchRequest,
  options: Omit<PagerOptions, "firstPage"> & ViewFetchHookOptions = {},
): ViewFetchState {
  const view = useConnectedView();
  const result = useToolResult();
  const key = JSON.stringify(request);
  const { nextArgs, upstreamCursor, pageTimeoutMs, enabled = true, rowsKey = "rows" } = options;
  const fromResult =
    options.firstPage === true ? defaultFirstPage(rowsKey) : options.firstPage || undefined;
  const ready = result.phase === "ready" && result.status === "ready";
  // With firstPage, wait for the tool result and start from its page.
  const first = fromResult && ready ? fromResult(result) : undefined;
  const waiting = fromResult !== undefined && result.phase !== "ready" && result.phase !== "failed";
  // The pager is rebuilt only when the request's value (or the result) changes, not on each render.
  const pager = useMemo(
    () =>
      view.pager(request, {
        ...(nextArgs ? { nextArgs } : {}),
        ...(upstreamCursor ? { upstreamCursor } : {}),
        ...(pageTimeoutMs !== undefined ? { pageTimeoutMs } : {}),
        ...(first ? { firstPage: first } : {}),
      }),
    [view, key, pageTimeoutMs, fromResult ? result.result : undefined],
  );
  const snapshot = useStore(pager.store);
  useEffect(() => {
    if (enabled && !waiting) void pager.start();
  }, [pager, enabled, waiting]);
  return useMemo(
    () => ({ ...snapshot, loadMore: pager.loadMore, reload: first ? pager.refetch : pager.start }),
    [snapshot, pager],
  );
}

/** useViewFetch's own options, beside the pager's. */
export interface ViewFetchHookOptions {
  /** Default true. Pass false to wait, for example until a selection exists. */
  enabled?: boolean;
  /**
   * Start from the tool result's first page instead of fetching it.
   * `true` reads the rows at `data[rowsKey]`, `data.total` and the kit cursor
   * from `_meta.nextCursor`, as useProgressivePages does; a function returns
   * the page itself (with `upstreamNextCursor` when the data carries the
   * vendor's token). The hook waits for the result; a result with no page
   * falls back to fetching. `reload` then fetches the first page.
   */
  firstPage?: boolean | ((result: ToolResultSnapshot) => FirstPage | undefined);
  /** For `firstPage: true`. Default "rows". */
  rowsKey?: string;
}

/**
 * A write the host holds for the person's confirmation. Returns the latest
 * write's state (undefined before the first) and a function that starts one.
 */
export function useHeldWrite(): [
  HeldWriteSnapshot | undefined,
  (name: string, args?: Record<string, unknown>, options?: HeldWriteOptions) => Promise<void>,
] {
  const view = useConnectedView();
  const [store, setStore] = useState<Store<HeldWriteSnapshot> | undefined>(undefined);
  const snapshot = useSyncExternalStore(
    store?.subscribe ?? noSubscribe,
    () => store?.get(),
    () => store?.get(),
  );
  const start = useCallback(
    (name: string, args?: Record<string, unknown>, options?: HeldWriteOptions) => {
      const write = view.heldWrite(name, args, options);
      setStore(write.store);
      return write.settled;
    },
    [view],
  );
  return [snapshot, start];
}

function noSubscribe(): () => void {
  return () => {};
}
