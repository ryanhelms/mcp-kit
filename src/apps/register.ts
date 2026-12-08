/* registerViews and prepareViews (Facade).
 *
 * One call puts a view on any McpServer: the model tool (via ext-apps'
 * registerAppTool, so `_meta.ui` stays on spec and the legacy flat key is
 * written too), the ui:// resource (via registerAppResource, with the MCP App
 * MIME type and `_meta.ui` on the contents item, where the spec reads it) and
 * the app tools. A server never learns the SDK's tool API, ext-apps' helpers,
 * the invariants, the budgets or resource caching on its own; the escape
 * hatches (raw `_meta`, extra app tools, returned SDK handles) keep it from
 * having to route around the kit when it needs something the kit lacks.
 */
import type {
  McpServer,
  RegisteredResource,
  RegisteredTool,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import { VIEW_META_KEY, type ViewResourceMeta } from "./contract/index.js";
import { McpKitError } from "../util/errors.js";
import { log } from "../util/logger.js";
import { clampBudget } from "../compaction/budget.js";
import { UI_BUDGET_BYTES, applyViewBudget, capSummary } from "./budget.js";
import { WIRE_LIMIT_CHARS } from "./limits.js";
import { viewUri } from "./define.js";
import { htmlReadCount, loadHtml } from "./html.js";
import { ViewInvariantError, checkViewInvariants } from "./invariants.js";
import { appToolPlan, modelToolPlan, uiResourceMeta, type ToolPlan } from "./plan.js";
import { progressReporter, type ProgressSource } from "./progress.js";
import { normaliseInput, normaliseOutput, type NormalisedSchema } from "./schema.js";
import type {
  AnyAppTool,
  AnyView,
  AppToolDefinition,
  CatalogLike,
  RawToolResult,
  ViewDefinition,
  ViewRunExtra,
  ViewRunResult,
} from "./types.js";

/** What a mismatch between `data` and the outputSchema does. */
export type ValidateDataMode = "error" | "warn" | "off";

export interface PrepareViewsOptions<Ctx> {
  /** The server's tool-name prefix: `cxalloy` for `cxalloy_readiness`. */
  prefix: string;
  /** App tools no single view owns (the kit's `<prefix>_view_fetch`, or a server's own). */
  appTools?: AppToolDefinition<Ctx>[];
  /** The vendor client's last-reported budget, put on every result's `_meta.rateLimit`. */
  rateLimitOf?: (ctx: Ctx) => unknown;
  /**
   * `error` fails a call whose data does not match its outputSchema, `warn`
   * logs it and answers anyway, `off` skips the check. Default: `error`, and
   * `warn` when NODE_ENV is "production", so tests and development catch a
   * drifted field while production keeps the model's summary flowing.
   */
  validateData?: ValidateDataMode;
  /** For the `endpoints` rule. */
  catalog?: CatalogLike;
  /** The server's other tool names, for `unique-name`. */
  reservedNames?: readonly string[];
  /**
   * Refuse to start when a view's HTML carries CSS animation (`no-animation`).
   * Default false: the finding is logged as a warning, because a view built
   * on a component library may carry a spinner or a skeleton sweep in its
   * CSS. Turn it on once a server's views ship none.
   */
  refuseAnimation?: boolean;
}

/** Per registration: the request's write switch and the context runs receive. */
export interface ViewRegistration<Ctx> {
  writesEnabled: boolean;
  context: Ctx;
}

export interface RegisteredViews {
  tools: Map<string, RegisteredTool>;
  resources: Map<string, RegisteredResource>;
}

export interface PreparedView {
  name: string;
  /** `ui://<prefix>/<view>/v<major>`. */
  uri: string;
  meta: ViewResourceMeta;
}

/** Views prepared once per process; `register` is all that runs per request. */
export interface ViewSet<Ctx> {
  readonly prefix: string;
  readonly views: readonly PreparedView[];
  register(server: McpServer, registration: ViewRegistration<Ctx>): RegisteredViews;
  /** `servers`: registrations so far. `htmlReads`: HTML files read while preparing (never after). */
  stats(): { servers: number; htmlReads: number };
}

interface PreparedTool {
  plan: ToolPlan;
  input: NormalisedSchema;
  output: NormalisedSchema | undefined;
  run: AnyAppTool["run"] | AnyView["run"];
  budget: { bytes: number | undefined; rowsKey: string | undefined; model?: number | undefined };
}

interface PreparedResource {
  uri: string;
  title: string;
  description: string;
  html: string;
  ui: ReturnType<typeof uiResourceMeta>;
  meta: ViewResourceMeta;
  extra: Record<string, unknown>;
}

function isRaw(out: ViewRunResult | RawToolResult): out is RawToolResult {
  return Array.isArray((out as RawToolResult).content) && !("summary" in out);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultMode(): ValidateDataMode {
  return process.env.NODE_ENV === "production" ? "warn" : "error";
}

/** The parts of the SDK's request-handler extra a run receives. */
type SdkExtra = { signal: AbortSignal } & ProgressSource;

/** The SDK-facing handler: summary, data validation, the dual budget, `_meta`, one log line. */
function handlerFor<Ctx>(
  tool: PreparedTool,
  ctx: Ctx,
  options: PrepareViewsOptions<Ctx>,
): (args: Record<string, unknown>, extra: SdkExtra) => Promise<CallToolResult> {
  const name = tool.plan.name;
  return async (args, sdkExtra) => {
    const meta = (extra: Record<string, unknown> = {}): Record<string, unknown> => {
      const out: Record<string, unknown> = { ...extra };
      const rateLimit = options.rateLimitOf?.(ctx);
      if (rateLimit !== undefined) out.rateLimit = rateLimit;
      return out;
    };
    const started = performance.now();
    const done = (ok: boolean) =>
      log.info("tool call", {
        tool: name,
        ok,
        durationMs: Math.round(performance.now() - started),
      });
    try {
      // A zod input schema was validated (and parsed) by the SDK. A JSON Schema
      // reached the SDK as a permissive shim, so the kit validates it here,
      // before the run, as the SDK would have.
      if (tool.input.kind === "json") {
        const check = tool.input.validate(args);
        if (!check.ok) {
          throw new McpKitError(
            `Input validation error: invalid arguments for tool ${name}: ${check.message}`,
          );
        }
      }
      // The token and sendNotification as the SDK handed them, and
      // reportProgress built from the two. Model and app tools alike.
      const extra: ViewRunExtra = {
        signal: sdkExtra.signal,
        ...(sdkExtra._meta === undefined ? {} : { _meta: sdkExtra._meta }),
        ...(sdkExtra.sendNotification === undefined
          ? {}
          : { sendNotification: sdkExtra.sendNotification }),
        reportProgress: progressReporter(name, sdkExtra),
      };
      const run = tool.run as (a: unknown, c: Ctx, e: ViewRunExtra) => Promise<unknown>;
      const out = (await run(args, ctx, extra)) as ViewRunResult | RawToolResult;
      if (tool.plan.role === "app" && isRaw(out)) {
        done(out.isError !== true);
        return { ...out, _meta: meta(out._meta) } as CallToolResult;
      }
      const result = out as ViewRunResult;
      const summary = typeof result.summary === "string" ? result.summary.trim() : "";
      if (summary === "") {
        throw new McpKitError(
          `${name} returned no summary.`,
          "Every view result must say in text what it shows: the model and text-only hosts read nothing else.",
        );
      }
      // The view's own model budget, clamped; 8 KB when unset.
      const cut =
        tool.budget.model === undefined
          ? capSummary(summary)
          : capSummary(summary, clampBudget(tool.budget.model));
      let data = result.data;
      if (data !== undefined && !isObject(data)) {
        throw new McpKitError(`${name} returned data that is not an object.`);
      }
      if (tool.output !== undefined) {
        if (data === undefined) {
          throw new McpKitError(`${name} declares an outputSchema but returned no data.`);
        }
        const mode = options.validateData ?? defaultMode();
        if (mode !== "off") {
          const check = tool.output.validate(data);
          if (!check.ok && mode === "error") {
            throw new McpKitError(
              `${name} returned data that does not match its outputSchema: ${check.message}`,
              "Fix the view's run or its outputSchema. Production logs this and answers with the summary alone.",
            );
          }
          if (!check.ok) {
            // A client that follows the spec rejects structuredContent that
            // does not match the listed outputSchema (the SDK's Client throws),
            // so the result cannot carry it. It degrades to the summary as an
            // error result, which skips that check: the model still reads what
            // the view would have shown, and the view shows its failed state
            // with this text.
            log.warn("view data does not match its outputSchema", {
              tool: name,
              error: check.message,
            });
            done(false);
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text:
                    `${cut.text}\n\n(The view cannot show this result: its data did not match ` +
                    "the view's schema. Details were logged.)",
                },
              ],
              _meta: meta({ dataInvalid: true }),
            };
          }
        }
      }
      const extraMeta: Record<string, unknown> = { ...(result.meta ?? {}) };
      if (cut.truncated) extraMeta.summaryTruncated = true;
      if (data !== undefined) {
        const fitted = applyViewBudget(data as Record<string, unknown>, {
          name,
          budgetBytes: tool.budget.bytes,
          rowsKey: tool.budget.rowsKey,
          cursorAfter: result.cursorAfter,
        });
        data = fitted.data;
        if (fitted.truncated) extraMeta.truncated = true;
        if (fitted.nextCursor !== undefined) extraMeta.nextCursor = fitted.nextCursor;
      }
      done(true);
      return {
        content: [{ type: "text", text: cut.text }],
        ...(data === undefined ? {} : { structuredContent: data as Record<string, unknown> }),
        _meta: meta(extraMeta),
      };
    } catch (err) {
      done(false);
      if (err instanceof McpKitError) {
        return { isError: true, content: [{ type: "text", text: err.toDisplay() }], _meta: meta() };
      }
      log.error(`tool ${name} failed`, {
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      });
      return {
        isError: true,
        content: [
          { type: "text", text: `Internal error in ${name}. Details were logged to stderr.` },
        ],
        _meta: meta(),
      };
    }
  };
}

function appTool(def: AnyAppTool): PreparedTool {
  return {
    plan: appToolPlan(def),
    input: normaliseInput(def.inputSchema, `${def.name} inputSchema`),
    output:
      def.outputSchema === undefined
        ? undefined
        : normaliseOutput(def.outputSchema, `${def.name} outputSchema`),
    run: def.run,
    budget: { bytes: undefined, rowsKey: undefined },
  };
}

/**
 * Prepares views once, at startup: checks every invariant (and throws a
 * ViewInvariantError naming each violation), converts the schemas, reads and
 * hashes each view's HTML. Build it next to the token store and call
 * `register` from the transport's per-request buildServer.
 */
export function prepareViews<Ctx>(
  views: readonly ViewDefinition<Ctx, never, unknown>[] | readonly AnyView[],
  options: PrepareViewsOptions<Ctx>,
): ViewSet<Ctx> {
  const defs = views as readonly AnyView[];
  const { prefix } = options;
  // Schemas first: a zod 3 schema is a programming error with its own message.
  const tools: PreparedTool[] = [];
  const resources: PreparedResource[] = [];
  const prepared: PreparedView[] = [];
  const pending: Array<{ def: AnyView; output: NormalisedSchema; input: NormalisedSchema }> = [];
  for (const def of defs) {
    pending.push({
      def,
      input: normaliseInput(def.inputSchema, `${def.name} inputSchema`),
      output: normaliseOutput(def.outputSchema, `${def.name} outputSchema`),
    });
  }
  const extraTools = (options.appTools ?? []) as AnyAppTool[];
  const readsBefore = htmlReadCount();
  const { violations } = checkViewInvariants(defs, {
    prefix,
    catalog: options.catalog,
    reservedNames: options.reservedNames,
    appTools: extraTools,
  });
  // `no-animation` refuses only when asked to. A view built on a component
  // library may ship a busy spinner or a skeleton sweep in its CSS whether or
  // not it shows them, so refusing by default would stop such a server from
  // starting. By default, startup logs the finding; lint_app and the view's
  // own tests report it like any other rule.
  const fatal = options.refuseAnimation
    ? violations
    : violations.filter((v) => v.rule !== "no-animation");
  if (fatal.length > 0) throw new ViewInvariantError(fatal);
  for (const v of violations) {
    if (v.rule === "no-animation") {
      log.warn("view breaks no-animation", { view: v.subject, problem: v.message });
    }
  }

  for (const { def, input, output } of pending) {
    // A view that sets its own model budget is told when the two
    // budgets together can exceed the host's wire limit, where the frame
    // stops drawing the view. Only then: other views keep their output.
    if (def.modelBudgetBytes !== undefined) {
      const model = clampBudget(def.modelBudgetBytes);
      const ui = clampBudget(def.uiBudgetBytes ?? UI_BUDGET_BYTES);
      if (model + ui > WIRE_LIMIT_CHARS) {
        log.warn("view budgets exceed the wire limit", {
          view: def.name,
          modelBudgetBytes: model,
          uiBudgetBytes: ui,
          wireLimitChars: WIRE_LIMIT_CHARS,
          note: "A result that uses both may be shown as text with no view. Lower one budget, or accept that.",
        });
      }
    }
    const uri = viewUri(def.name, prefix, def.major ?? 1);
    const html = loadHtml(def, def.html);
    const meta: ViewResourceMeta = { uri, major: def.major ?? 1, hash: html.hash, etag: html.etag };
    prepared.push({ name: def.name, uri, meta });
    tools.push({
      plan: modelToolPlan(def, prefix, meta),
      input,
      output,
      run: def.run,
      budget: { bytes: def.uiBudgetBytes, rowsKey: def.rowsKey, model: def.modelBudgetBytes },
    });
    for (const t of def.appTools ?? []) tools.push(appTool(t));
    resources.push({
      uri,
      title: def.title,
      description: def.description,
      html: html.text,
      ui: uiResourceMeta(def),
      meta,
      extra: def.resourceMeta ?? {},
    });
  }
  for (const t of extraTools) tools.push(appTool(t));

  const htmlReads = htmlReadCount() - readsBefore;
  let servers = 0;
  log.info("views prepared", { views: prepared.length, tools: tools.length, prefix });

  return {
    prefix,
    views: prepared,
    stats: () => ({ servers, htmlReads }),
    register(server, registration) {
      servers += 1;
      const registered: RegisteredViews = { tools: new Map(), resources: new Map() };
      for (const tool of tools) {
        if (tool.plan.write && !registration.writesEnabled) continue;
        const handle = registerAppTool(
          server,
          tool.plan.name,
          {
            ...(tool.plan.title === undefined ? {} : { title: tool.plan.title }),
            description: tool.plan.description,
            inputSchema: tool.input.sdk as never,
            ...(tool.output === undefined ? {} : { outputSchema: tool.output.sdk as never }),
            annotations: tool.plan.annotations,
            _meta: tool.plan.meta as never,
          },
          handlerFor(tool, registration.context, options) as never,
        );
        registered.tools.set(tool.plan.name, handle);
      }
      for (const r of resources) {
        const ui = { ...r.ui };
        const handle = registerAppResource(
          server,
          r.title,
          r.uri,
          { description: r.description, mimeType: RESOURCE_MIME_TYPE, _meta: { ui } },
          async () => ({
            contents: [
              {
                uri: r.uri,
                mimeType: RESOURCE_MIME_TYPE,
                text: r.html,
                _meta: { ...r.extra, ui, [VIEW_META_KEY]: r.meta },
              },
            ],
          }),
        );
        registered.resources.set(r.uri, handle);
      }
      return registered;
    },
  };
}

/** Options for the one-shot {@link registerViews}: the prepare options plus one registration. */
export type RegisterViewsContext<Ctx> = PrepareViewsOptions<Ctx> & ViewRegistration<Ctx>;

/**
 * Registers views on one server. Pass a ViewSet from {@link prepareViews} on
 * the per-request path; passing definitions prepares them on every call
 * (invariants included). A definition's HTML is still read only once per
 * process either way.
 */
export function registerViews<Ctx>(
  server: McpServer,
  views: ViewSet<Ctx> | readonly AnyView[],
  context: RegisterViewsContext<Ctx> | ViewRegistration<Ctx>,
): RegisteredViews {
  const set = Array.isArray(views)
    ? prepareViews(views as readonly AnyView[], context as RegisterViewsContext<Ctx>)
    : (views as ViewSet<Ctx>);
  return set.register(server, { writesEnabled: context.writesEnabled, context: context.context });
}
