/**
 * @ryanhelms/mcp-kit/apps — MCP Apps for any McpServer.
 *
 * defineView declares a view: a model tool that returns a summary for the
 * model and data for the view, its ui:// resource, and its app-only tools.
 * prepareViews checks the invariants and reads the HTML once at startup;
 * registerViews (or a ViewSet's register) puts them on a server. Kit servers
 * pass `views` to createToolTable instead and get `<prefix>_view_fetch`.
 */
export * from "./types.js";
export { defineView, viewSlug, viewUri } from "./define.js";
export { isExplicitHost } from "./csp.js";
export {
  MODEL_BUDGET_BYTES,
  UI_BUDGET_BYTES,
  applyViewBudget,
  capSummary,
  type ViewBudgetOptions,
  type ViewBudgetResult,
} from "./budget.js";
export {
  ViewInvariantError,
  checkViewInvariants,
  checkViewResult,
  type CheckedResult,
  type ListedViewTool,
  type ViewInvariantOptions,
} from "./invariants.js";
export {
  describeAnimation,
  findAnimation,
  findCssAnimation,
  findScriptAnimation,
  type AnimationFinding,
} from "./motion.js";
export {
  prepareViews,
  registerViews,
  type PrepareViewsOptions,
  type PreparedView,
  type RegisterViewsContext,
  type RegisteredViews,
  type ValidateDataMode,
  type ViewRegistration,
  type ViewSet,
} from "./register.js";
export type { JsonSchemaObject, ViewSchema } from "./schema.js";
export {
  VIEW_META_KEY,
  APP_CALL_DEADLINE_MS,
  MCP_APP_MIME_TYPE,
  VIEW_INVARIANT_RULES,
  VIEW_LOADING_TOKENS,
  type ViewInvariantResult,
  type ViewInvariantRule,
  type ViewInvariantViolation,
  type ViewResourceMeta,
} from "./contract/index.js";
export { viewHtmlUrl, type ViewHtmlUrlOptions } from "./viewFiles.js";
export {
  SUMMARY_LIMIT_CHARS,
  VIEW_DATA_BUDGET_BYTES,
  WIRE_LIMIT_CHARS,
  cutText,
  fitItems,
  fitMarkdown,
  jsonBytes,
} from "./limits.js";
export {
  noAnimationCss,
  type NoAnimationCssPlugin,
  type NoAnimationCssRoot,
} from "./noAnimationCss.js";
