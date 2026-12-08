/**
 * @ryanhelms/mcp-kit/apps/contract — the MCP Apps shapes shared by a server, its
 * views and the host that draws them.
 *
 * Types and JSON Schema only, and it imports nothing: a host may keep one
 * zod in the browser or be on a different zod major, so a host takes its
 * types from here rather than from the kit's server or view code. A test
 * fails if a file in this directory gains an import.
 *
 * The JSON Schemas are draft-07, the dialect the MCP SDK's own validator
 * (ajv) reads by default.
 */

/** The AG-UI activity type a host emits for a tool result with a view. */
export const MCP_APPS_ACTIVITY_TYPE = "mcp-apps";

/** The MIME type of a view's `ui://` resource (the spec's, as ext-apps writes it). */
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

/**
 * Where the kit puts a view's identity on its resource contents and model
 * tool `_meta`: `{ uri, major, hash, etag }`. A host caches the HTML by URI
 * and `hash`, so a rebuilt view replaces a cached copy without a new URI.
 */
export const VIEW_META_KEY = "ai.helms/view";

/**
 * Asks the host to say which view is calling. When a tool's `_meta` carries
 * this key with an argument name as its value, a host that knows which view's
 * frame made the call MUST set that argument to the calling view's model tool
 * name, overwriting whatever the view sent.
 *
 * `<prefix>_view_fetch` and `<prefix>_view_write` carry it with `"view"`. One
 * app-only tool serves every view of a server, so without it a view's claim
 * is its own word, and a script in any view could name another view to reach
 * that view's endpoints. Only the host knows which frame made the call.
 */
export const CALLING_VIEW_ARG_META_KEY = "ai.helms/callingViewArg";

export interface ViewResourceMeta {
  /** `ui://<prefix>/<view>/v<major>`. */
  uri: string;
  /** The major version in the URI. A new major is a new contract. */
  major: number;
  /** SHA-256 of the view's HTML, hex. Read once when the server starts. */
  hash: string;
  /** A strong HTTP entity tag for the HTML, for hosts that cache over HTTP. */
  etag: string;
}

/** One MCP content block. Only `type` is relied on; the rest passes through. */
export interface McpAppsContentBlock {
  type: string;
  [key: string]: unknown;
}

/** A `CallToolResult`, without the SDK's types. */
export interface McpAppsToolResult {
  content: McpAppsContentBlock[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

/**
 * The content of an `mcp-apps` activity: what a host stores per tool
 * call with a view, in CopilotKit's shape with two differences: `serverHash`
 * is optional, and a cut result says so (`truncated`, `bytes`).
 */
export interface McpAppsActivityContent {
  /** The tool's `_meta.ui.resourceUri`. */
  resourceUri: string;
  /** The system the tool belongs to (the host's system id). */
  serverId: string;
  /**
   * Identifies the server instance and version the result came from.
   * Optional, and a host may omit it on purpose. CopilotKit
   * 1.71.2's built-in `mcp-apps` renderer requires it, proxies resource reads
   * through `/agui` and sandboxes the view more weakly than a strict host
   * may allow. Without `serverHash` that renderer refuses the content, so only
   * the host's own renderer draws it.
   */
  serverHash?: string;
  /** The arguments the tool was called with. */
  toolInput: Record<string, unknown>;
  /** The tool result. The model read only its text; the view reads the rest. */
  result: McpAppsToolResult;
  /**
   * Present, and `true`, only when the content was over the host's wire
   * limit and was cut. The host drops `structuredContent` and the non-text
   * blocks first, then the result's `_meta`, and then cuts the text. A view
   * that sees it shows that it has less than there was.
   */
  truncated?: true;
  /** With `truncated`: the full serialised size of the content before cutting. */
  bytes?: number;
}

export const MCP_APPS_ACTIVITY_CONTENT_SCHEMA = {
  $schema: "http://json-schema.org/draft-07/schema#",
  title: "McpAppsActivityContent",
  type: "object",
  required: ["resourceUri", "serverId", "toolInput", "result"],
  properties: {
    resourceUri: { type: "string", pattern: "^ui://" },
    serverId: { type: "string", minLength: 1 },
    serverHash: { type: "string" },
    toolInput: { type: "object" },
    result: {
      type: "object",
      required: ["content"],
      properties: {
        content: {
          type: "array",
          items: { type: "object", required: ["type"], properties: { type: { type: "string" } } },
        },
        structuredContent: { type: "object" },
        isError: { type: "boolean" },
        _meta: { type: "object" },
      },
    },
    truncated: { const: true },
    bytes: { type: "integer", minimum: 0 },
  },
} as const;

/**
 * The view invariants. Each has one implementation, in
 * `@ryanhelms/mcp-kit/apps` `checkViewInvariants`, which a server runs at
 * startup and the marketplace's `lint_app` bundles.
 *
 * - `prefix`: every tool name carries the server's prefix.
 * - `unique-name`: tool names and view URIs are unique.
 * - `versioned-uri`: a view's URI is `ui://<prefix>/<view>/v<major>`.
 * - `html`: a view's HTML is a non-empty HTML5 document.
 * - `output-schema`: a view's model tool declares an outputSchema.
 * - `model-visible`: a view's model tool is visible to the model.
 * - `app-only-hidden`: an app tool is visible to the app only (`["app"]`).
 * - `write-prefix`: a write app tool says `[WRITE]`, is not read-only, and
 *   lists `"app"` explicitly.
 * - `write-gate`: no write app tool is registered while writes are off.
 * - `csp-explicit-host`: every CSP domain is an explicit https origin (or a
 *   loopback http one), never a wildcard.
 * - `endpoints`: a view's declared catalog endpoints exist, reads are GETs
 *   and writes are writes.
 * - `summary`: a result carries a non-empty model summary (checked per call).
 * - `data-schema`: a result's data validates against the outputSchema
 *   (checked per call, in tests and development).
 * - `no-animation`: a view's HTML carries no CSS animation, no
 *   `@keyframes` and nothing `infinite`. The kit's design rules ban looping
 *   animation, so a view loads with a static skeleton and real progress.
 * - `pending-skeleton`: a view with its input and no result draws
 *   a skeleton, hidden from assistive technology, under a "loading"
 *   announcement. It needs a rendered view, so it is checked by
 *   `@ryanhelms/mcp-kit/testing/host` `checkPendingSkeleton` in the view's
 *   own tests, while the fake host holds the result.
 */
export const VIEW_INVARIANT_RULES = [
  "prefix",
  "unique-name",
  "versioned-uri",
  "html",
  "output-schema",
  "model-visible",
  "app-only-hidden",
  "write-prefix",
  "write-gate",
  "csp-explicit-host",
  "endpoints",
  "summary",
  "data-schema",
  "no-animation",
  "pending-skeleton",
] as const;

export type ViewInvariantRule = (typeof VIEW_INVARIANT_RULES)[number];

export interface ViewInvariantViolation {
  rule: ViewInvariantRule;
  /** The tool name or view URI the violation is about. */
  subject: string;
  message: string;
}

export interface ViewInvariantResult {
  ok: boolean;
  violations: ViewInvariantViolation[];
}

export const VIEW_INVARIANT_RESULT_SCHEMA = {
  $schema: "http://json-schema.org/draft-07/schema#",
  title: "ViewInvariantResult",
  type: "object",
  required: ["ok", "violations"],
  properties: {
    ok: { type: "boolean" },
    violations: {
      type: "array",
      items: {
        type: "object",
        required: ["rule", "subject", "message"],
        properties: {
          rule: { enum: [...VIEW_INVARIANT_RULES] },
          subject: { type: "string" },
          message: { type: "string" },
        },
      },
    },
  },
} as const;

/**
 * The view-fetch exchange (`<prefix>_view_fetch`), shared by the
 * server tool and the view's pager.
 */
export interface ViewFetchRequest {
  /** The view's model tool name; its declared endpoints are the allowlist. */
  view: string;
  /** A catalog endpoint the view declared. Ignored when `cursor` is given. */
  endpoint_id?: string;
  /** Path and query parameters, as for `<prefix>_call`. */
  args?: Record<string, string | number | boolean>;
  /** The kit cursor from a previous answer cut by the UI budget. */
  cursor?: string;
  /** Dot-paths to keep on each row. */
  fields?: string[];
}

export interface ViewFetchResult {
  endpoint_id: string;
  /** Rows for a list endpoint, the record for a detail read. */
  data: unknown;
  count?: number;
  total?: number;
  /** True when the UI budget cut rows from this page; `nextCursor` reaches them. */
  truncated: boolean;
  /** The kit cursor: the rest of this upstream page. */
  nextCursor?: string;
  /** The vendor's own next-page token, to pass back in `args` as its API wants. */
  upstreamNextCursor?: string;
  /**
   * The parameter that takes `upstreamNextCursor` back, when the op
   * names one (its paginator, or cursorPagingParams), and where it goes:
   * `args` (the query) or `body` (a POST read that pages in its JSON body).
   */
  upstreamCursorParam?: string;
  upstreamCursorIn?: "args" | "body";
  hint?: string;
}

/**
 * Every host style variable the MCP Apps spec defines, as ext-apps 1.7.5's
 * schema lists them. A host must send no other key: 1.7.5's App validates
 * the host context at `ui/initialize`, and one unknown key in
 * `styles.variables` fails the whole handshake, so the view never connects.
 * The kit's view ignores anything outside this list, and the fake host
 * refuses to send it.
 */
export const MCP_UI_STYLE_VARIABLES = [
  "--color-background-primary",
  "--color-background-secondary",
  "--color-background-tertiary",
  "--color-background-inverse",
  "--color-background-ghost",
  "--color-background-info",
  "--color-background-danger",
  "--color-background-success",
  "--color-background-warning",
  "--color-background-disabled",
  "--color-text-primary",
  "--color-text-secondary",
  "--color-text-tertiary",
  "--color-text-inverse",
  "--color-text-ghost",
  "--color-text-info",
  "--color-text-danger",
  "--color-text-success",
  "--color-text-warning",
  "--color-text-disabled",
  "--color-border-primary",
  "--color-border-secondary",
  "--color-border-tertiary",
  "--color-border-inverse",
  "--color-border-ghost",
  "--color-border-info",
  "--color-border-danger",
  "--color-border-success",
  "--color-border-warning",
  "--color-border-disabled",
  "--color-ring-primary",
  "--color-ring-secondary",
  "--color-ring-inverse",
  "--color-ring-info",
  "--color-ring-danger",
  "--color-ring-success",
  "--color-ring-warning",
  "--font-sans",
  "--font-mono",
  "--font-weight-normal",
  "--font-weight-medium",
  "--font-weight-semibold",
  "--font-weight-bold",
  "--font-text-xs-size",
  "--font-text-sm-size",
  "--font-text-md-size",
  "--font-text-lg-size",
  "--font-heading-xs-size",
  "--font-heading-sm-size",
  "--font-heading-md-size",
  "--font-heading-lg-size",
  "--font-heading-xl-size",
  "--font-heading-2xl-size",
  "--font-heading-3xl-size",
  "--font-text-xs-line-height",
  "--font-text-sm-line-height",
  "--font-text-md-line-height",
  "--font-text-lg-line-height",
  "--font-heading-xs-line-height",
  "--font-heading-sm-line-height",
  "--font-heading-md-line-height",
  "--font-heading-lg-line-height",
  "--font-heading-xl-line-height",
  "--font-heading-2xl-line-height",
  "--font-heading-3xl-line-height",
  "--border-radius-xs",
  "--border-radius-sm",
  "--border-radius-md",
  "--border-radius-lg",
  "--border-radius-xl",
  "--border-radius-full",
  "--border-width-regular",
  "--shadow-hairline",
  "--shadow-sm",
  "--shadow-md",
  "--shadow-lg",
] as const;

export type McpUiStyleVariable = (typeof MCP_UI_STYLE_VARIABLES)[number];

/**
 * The adapter between the MCP Apps host style variables and the kit's token
 * custom properties (`@ryanhelms/mcp-kit/view/tokens.css`). Inside a view,
 * `@ryanhelms/mcp-kit/view` writes each host value onto the tokens named here,
 * so components drawn with the tokens take the host's look. A host can read
 * the same table the other way round to build its host context, so one table
 * serves both directions. Spacing is left out on purpose, as in the spec.
 *
 * `tokens.css` defines every token named here. A token rename must change
 * this table, the stylesheet and the test that lists its names.
 */
export const HOST_STYLE_TOKEN_MAP = {
  "--color-background-primary": ["--surface-page", "--surface-card"],
  "--color-background-secondary": ["--surface-subtle"],
  "--color-background-inverse": ["--surface-dark"],
  "--color-background-danger": ["--status-crit-bg"],
  "--color-background-success": ["--status-ok-bg"],
  "--color-background-warning": ["--status-warn-bg"],
  "--color-text-primary": ["--text-heading", "--text-body"],
  "--color-text-secondary": ["--text-muted"],
  "--color-text-inverse": ["--text-on-dark"],
  "--color-text-danger": ["--text-error", "--status-crit"],
  "--color-text-success": ["--status-ok"],
  "--color-text-warning": ["--status-warn"],
  "--color-border-primary": ["--border-default"],
  "--color-border-secondary": ["--border-strong-color"],
  "--font-sans": ["--font-body", "--font-display"],
  "--font-mono": ["--font-mono"],
  "--font-weight-normal": ["--fw-regular"],
  "--font-weight-medium": ["--fw-medium"],
  "--font-weight-semibold": ["--fw-semibold"],
  "--font-weight-bold": ["--fw-bold"],
  "--font-text-sm-size": ["--fs-sm"],
  "--font-text-md-size": ["--fs-body"],
  "--font-text-lg-size": ["--fs-body-lg"],
  "--border-radius-xs": ["--radius-xs"],
  "--border-radius-sm": ["--radius-sm"],
  "--border-radius-md": ["--radius-md"],
  "--border-radius-lg": ["--radius-lg"],
  "--border-radius-full": ["--radius-pill"],
  "--border-width-regular": ["--border-hairline"],
  "--shadow-sm": ["--shadow-card"],
  "--shadow-md": ["--shadow-card-hover"],
  "--shadow-lg": ["--shadow-overlay"],
} as const satisfies Record<string, readonly string[]>;

export type HostStyleVariable = keyof typeof HOST_STYLE_TOKEN_MAP;

/**
 * The token custom properties the kit's loading atoms (the
 * skeleton shapes and the progress bar in `@ryanhelms/mcp-kit/view`) are
 * drawn with. Each is used with a fallback, so a view that has not
 * loaded the tokens still shows a skeleton. A view template's token check
 * reads this list, so a token rename fails there rather than turning a
 * skeleton invisible. `tokens.css` defines every one.
 */
export const VIEW_LOADING_TOKENS = [
  "--skeleton-base",
  "--surface-subtle",
  "--border-default",
  "--brand-primary",
  "--text-muted",
  "--fs-sm",
  "--radius-sm",
  "--radius-md",
  "--radius-pill",
  "--space-1",
  "--space-2",
  "--space-3",
  "--space-4",
] as const;

export type ViewLoadingToken = (typeof VIEW_LOADING_TOKENS)[number];

/**
 * How long a host may give one app tool call, waiting for its turn
 * included (12 s, a conservative bound). A view's paged reads
 * use it as each call's request timeout, so a page that will not come fails
 * at the host's deadline rather than the SDK's 60 s default.
 */
export const APP_CALL_DEADLINE_MS = 12_000;
