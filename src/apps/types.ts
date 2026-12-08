import type { ServerNotification, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { ViewSchema } from "./schema.js";

/** Origins a view needs (`_meta.ui.csp` on its resource). Every list defaults to empty. */
export interface ViewCsp {
  /** `connect-src`: fetch, XHR, WebSocket. */
  connectDomains?: readonly string[];
  /** `script-src`, `style-src`, `img-src`, `font-src`, `media-src`. */
  resourceDomains?: readonly string[];
  /** `frame-src`. */
  frameDomains?: readonly string[];
  /** `base-uri`. */
  baseUriDomains?: readonly string[];
}

/** Browser features a view asks for (`_meta.ui.permissions`). A host MAY grant them. */
export interface ViewPermissions {
  camera?: Record<string, never>;
  microphone?: Record<string, never>;
  geolocation?: Record<string, never>;
  clipboardWrite?: Record<string, never>;
}

export type Visibility = "model" | "app";

/** What a view's (or an app tool's) run returns: one result, two audiences. */
export interface ViewRunResult<D = unknown> {
  /**
   * What the model reads, and all a text-only host shows. Must not be empty.
   * Kept inside the model budget (8 KB, or the view's `modelBudgetBytes`):
   * a longer summary is cut, never failed.
   */
  summary: string;
  /** `structuredContent`: what the view reads. Kept inside the UI budget. */
  data: D;
  /** Extra keys for the result's `_meta` (escape hatch). Kit keys win. */
  meta?: Record<string, unknown>;
  /**
   * When the UI budget cuts rows from `data[rowsKey]`, the cursor that
   * reaches the rest, given how many rows were kept. Put on `_meta.nextCursor`.
   */
  cursorAfter?: (kept: number) => string;
}

/**
 * One step of a long call, for {@link ViewRunExtra.reportProgress}. It reaches
 * the caller as MCP `notifications/progress`; a host may draw it as the
 * frame's status line, and as a determinate bar when `total` is given.
 */
export interface ViewProgressReport {
  /** Units done so far: reads landed, rows read. Sent as `progress`; MCP wants it to grow every step. */
  done: number;
  /** Units in all, only when known for certain. Never a guess: leave it out and no bar end is drawn. */
  total?: number;
  /** A few words for the status line: "Read 200 of 1,088 RFIs". */
  message?: string;
}

/** The request's `_meta`, as the caller sent it. */
export interface ViewRequestMeta {
  /** Present when the caller asked for progress on this call. */
  progressToken?: string | number;
  [key: string]: unknown;
}

/**
 * Per-call context the SDK hands a tool, trimmed to what a view needs. The
 * kit fills every field when it calls a view's or an app tool's `run`; the
 * fields after `signal` are optional only so a test may call `run` with
 * `{ signal }` alone.
 */
export interface ViewRunExtra {
  /** Aborted when the caller cancels the request. */
  signal: AbortSignal;
  /** The request's `_meta`, as the SDK hands it on: `progressToken` when the caller asked for progress. */
  _meta?: ViewRequestMeta;
  /** The SDK's own: sends a notification tied to this request, on its stream. */
  sendNotification?: (notification: ServerNotification) => Promise<void>;
  /**
   * Sends one step as `notifications/progress` with the caller's token.
   * Does nothing when the caller sent no token. Never rejects: a failed send is
   * logged once, and the rest of the call's steps are dropped.
   */
  reportProgress?: (step: ViewProgressReport) => Promise<void>;
}

/** A raw CallToolResult an app tool may return instead of a ViewRunResult. */
export interface RawToolResult {
  content: Array<{ type: string; [key: string]: unknown }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

/**
 * A tool only the view may call (`_meta.ui.visibility: ["app"]`): paging,
 * filters, drill-down, or a held write the person confirms.
 */
export interface AppToolDefinition<Ctx = unknown, A = Record<string, unknown>> {
  /** Carries the server prefix. */
  name: string;
  title?: string;
  /** A write tool's description starts with `[WRITE]`. */
  description: string;
  inputSchema?: ViewSchema;
  outputSchema?: ViewSchema;
  /**
   * A write: registered only while writes are enabled, never read-only, and
   * listing `"app"` explicitly. Its run audits the write itself, as a vendor
   * write tool does; the kit's `<prefix>_view_write` audits for you.
   */
  write?: boolean;
  annotations?: ToolAnnotations;
  /** Raw `_meta` merged onto the tool (escape hatch). */
  meta?: Record<string, unknown>;
  run: (args: A, ctx: Ctx, extra: ViewRunExtra) => Promise<ViewRunResult | RawToolResult>;
}

/** Where a view's HTML comes from: a file path or URL read once, or inline text. */
export type ViewHtml = string | URL | { text: string };

/**
 * One MCP App view: a model tool, its `ui://` resource and its app tools.
 * Built with {@link defineView}; registered with `registerViews` or a ToolTable.
 */
export interface ViewDefinition<Ctx = unknown, A = Record<string, unknown>, D = unknown> {
  /** The model tool's name, carrying the server prefix: `procore_rfi_aging`. */
  name: string;
  title: string;
  /** Model-facing: what the tool shows and when to use it. */
  description: string;
  /** The major in `ui://<prefix>/<view>/v<major>`. A breaking data change is a new major. Default 1. */
  major?: number;
  inputSchema?: ViewSchema;
  /** The schema of `data` (structuredContent). Required: it is the view's contract. */
  outputSchema: ViewSchema;
  /** The view's single-file HTML build. */
  html: ViewHtml;
  csp?: ViewCsp;
  permissions?: ViewPermissions;
  /** Ask the host for a border and background. Default true. */
  prefersBorder?: boolean;
  /** A dedicated sandbox origin, in the host's own format (host-dependent). */
  domain?: string;
  /**
   * Catalog servers: the catalog GETs `<prefix>_view_fetch` may run for this
   * view. The list is part of the view's review: nothing else is reachable.
   */
  endpoints?: readonly string[];
  /** Catalog servers: the catalog writes `<prefix>_view_write` may run for this view. */
  writeEndpoints?: readonly string[];
  /** Extra app-only tools for this view. */
  appTools?: AppToolDefinition<Ctx>[];
  /** A top-level array in `data` the UI budget may cut from the tail. */
  rowsKey?: string | undefined;
  /** The UI budget for `data`, in bytes: 1 KB to 64 KB. Default 64 KB. */
  uiBudgetBytes?: number | undefined;
  /**
   * The model's budget for `summary`, in bytes: 1 KB to 64 KB,
   * clamped. Default 8 KB (MODEL_BUDGET_BYTES). Raise it for a
   * read whose text the model needs whole (a page body, an issue
   * description).
   *
   * The two budgets share one wire limit. A host may draw a view only
   * while the whole activity (the view's URI, the tool input, `data`, the
   * summary and `_meta`) is under 32,000 characters (WIRE_LIMIT_CHARS);
   * past that the person sees the summary as text and no view. The model
   * reads the summary either way. So `modelBudgetBytes + uiBudgetBytes`
   * under about 30,000 keeps the view drawn. Over it, the view is drawn only
   * for results that happen to be small; the kit cuts neither half to fit.
   * Registration logs a warning ("view budgets exceed the wire limit") when
   * the two clamped budgets add up to more than WIRE_LIMIT_CHARS. Note that
   * `uiBudgetBytes` defaults to 64 KB, so set it too.
   */
  modelBudgetBytes?: number | undefined;
  /** The model tool's visibility. Default `["model", "app"]`, so the view can refresh itself. */
  visibility?: Visibility[];
  /** Merged over `{ readOnlyHint: true }`. */
  annotations?: ToolAnnotations;
  /** Raw `_meta` merged onto the model tool (escape hatch). `ui.resourceUri` stays the kit's. */
  meta?: Record<string, unknown>;
  /** Raw `_meta` merged onto the resource contents (escape hatch). `ui` stays the kit's. */
  resourceMeta?: Record<string, unknown>;
  run: (args: A, ctx: Ctx, extra: ViewRunExtra) => Promise<ViewRunResult<D>>;
}

/** The catalog shape the endpoint checks need; a CatalogIndex satisfies it. */
export interface CatalogLike {
  byId: ReadonlyMap<string, { method: string; writes: boolean }>;
}

/**
 * A tool or resource as a live server lists it: what checkViewInvariants
 * reads when it lints a running server (the marketplace's lint_app).
 */
export interface ViewManifest {
  tools: Array<{
    name: string;
    description?: string | undefined;
    annotations?: { readOnlyHint?: boolean | undefined } | undefined;
    outputSchema?: Record<string, unknown> | undefined;
    _meta?: Record<string, unknown> | undefined;
  }>;
  resources: Array<{
    uri: string;
    mimeType?: string | undefined;
    text?: string | undefined;
    blob?: string | undefined;
    _meta?: Record<string, unknown> | undefined;
  }>;
}

/** Any view, whatever its context, argument and data types (for code that only reads definitions). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyView = ViewDefinition<any, any, any>;

/** Any app tool, whatever its context and argument types. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyAppTool = AppToolDefinition<any, any>;
