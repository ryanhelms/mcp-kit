import { statSync } from "node:fs";
import type { McpServer, RegisteredTool as SdkTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { prepareViews, type ValidateDataMode, type ViewSet } from "../apps/register.js";
import type { AnyView } from "../apps/types.js";
import { loadCompiled, type LearningConfig } from "../learning/store.js";
import type { CompiledPlan } from "../learning/types.js";
import { log } from "../util/logger.js";
import { planInputSchema, runCompiled, wrapHandler, type AuditActorFn } from "./compiled.js";
import { viewCatalogTools } from "./viewFetch.js";
import type {
  KitToolContext,
  RegisteredTool as VendorTool,
  ToolHost,
  VendorProfile,
} from "./types.js";
import { executeHooksFor } from "./types.js";

/**
 * Checks the invariants every tool list must hold, generated and vendor alike:
 * unique names, the vendor prefix on everything, [WRITE] on write tools.
 */
export function checkToolInvariants<Ctx extends KitToolContext>(
  tools: VendorTool<Ctx>[],
  prefix: string,
): void {
  const names = new Set(tools.map((t) => t.name));
  if (names.size !== tools.length) throw new Error("Duplicate primitive tool name.");
  for (const t of tools) {
    if (!t.name.startsWith(`${prefix}_`)) {
      throw new Error(`Tool ${t.name} missing ${prefix}_ prefix.`);
    }
    if (t.write && !t.description.startsWith("[WRITE]")) {
      throw new Error(`Write tool ${t.name} description must start with [WRITE].`);
    }
  }
}

/**
 * Registers one vendor tool (generated or the server's own). Named
 * registerVendorTool because ext-apps exports a registerAppTool that
 * means something else (a tool carrying an MCP App), and the kit now wraps it.
 * Never exported, so no alias is kept.
 */
function registerVendorTool<Ctx extends KitToolContext>(
  server: McpServer,
  tool: VendorTool<Ctx>,
  ctx: Ctx,
  profile: VendorProfile<Ctx>,
): void {
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      // Never name a write tool this caller is not offered.
      description:
        ctx.config.writesEnabled || tool.readOnlyDescription === undefined
          ? tool.description
          : tool.readOnlyDescription,
      inputSchema: tool.inputSchema,
      annotations: { readOnlyHint: !tool.write },
    },
    wrapHandler(tool.name, tool.handler, ctx, profile),
  );
}

export function registerCompiledPlan<Ctx extends KitToolContext>(
  server: McpServer,
  plan: CompiledPlan,
  ctx: Ctx,
  profile: VendorProfile<Ctx>,
  auditActor: AuditActorFn<Ctx>,
  handles: Map<string, SdkTool>,
): void {
  const handle = server.registerTool(
    plan.name,
    {
      title: plan.title,
      description:
        `${plan.description} Compiled shortcut (cluster_id=${plan.cluster}). ` +
        `Prefer this over ${profile.prefix}_solve for this intent.`,
      inputSchema: planInputSchema(
        plan,
        profile.contextSchema,
        executeHooksFor(profile, ctx).protectedContextKeys,
      ),
      annotations: { readOnlyHint: !plan.write },
    },
    wrapHandler(
      plan.name,
      (args, c) => runCompiled(plan, args, c, profile, auditActor),
      ctx,
      profile,
    ),
  );
  handles.set(plan.name, handle);
}

export function bindHost<Ctx extends KitToolContext>(
  server: McpServer,
  ctx: Ctx,
  profile: VendorProfile<Ctx>,
  auditActor: AuditActorFn<Ctx>,
  handles: Map<string, SdkTool>,
  plans: Map<string, CompiledPlan>,
  /** Called after a plan is registered or evicted, so a ToolTable re-reads. */
  onChange?: () => void,
): ToolHost {
  return {
    registerCompiled: (plan) => {
      registerCompiledPlan(server, plan, ctx, profile, auditActor, handles);
      plans.set(plan.name, plan);
      onChange?.();
      server.sendToolListChanged();
      log.info("compiled tool registered", { name: plan.name });
    },
    unregisterCompiled: (name) => {
      handles.get(name)?.remove();
      handles.delete(name);
      plans.delete(name);
      onChange?.();
      server.sendToolListChanged();
      log.info("compiled tool evicted", { name });
    },
    /**
     * A plan may only stand in for a call it actually matches. When the caller
     * names both a cluster and an endpoint, BOTH must agree — otherwise an
     * unrelated shortcut on the same endpoint would silently answer a
     * different question, or a cluster match would override an explicitly
     * requested endpoint. Only fall back to endpoint-only matching when the
     * caller supplied no cluster at all.
     */
    findCompiled: (cluster_id, endpoint_id) => {
      if (cluster_id) {
        for (const plan of plans.values()) {
          if (plan.cluster !== cluster_id) continue;
          if (endpoint_id && plan.endpointId !== endpoint_id) continue;
          return plan;
        }
        return undefined;
      }
      if (endpoint_id) {
        for (const plan of plans.values()) if (plan.endpointId === endpoint_id) return plan;
      }
      return undefined;
    },
  };
}

export interface RegisterAllOptions<Ctx extends KitToolContext> {
  tools: VendorTool<Ctx>[];
  profile: VendorProfile<Ctx>;
  auditActor: AuditActorFn<Ctx>;
  /**
   * MCP App views, registered on every server the table builds,
   * beside the vendor tools. Their invariants are checked and their HTML read
   * once, here; a view that declares catalog endpoints gets the generated
   * `<prefix>_view_fetch` (and `<prefix>_view_write` for declared writes).
   */
  views?: readonly AnyView[];
  /** What a view's data/outputSchema mismatch does. See PrepareViewsOptions.validateData. */
  validateViewData?: ValidateDataMode;
  /** Refuse to start when a view's HTML carries CSS animation. See PrepareViewsOptions.refuseAnimation. */
  refuseViewAnimation?: boolean;
}

/** What a ToolTable has done since it was built — its "how to check". */
export interface ToolTableStats {
  /** Per-request servers the table has registered onto. */
  servers: number;
  /** Times the compiled-plan directory was read from disk. */
  planLoads: number;
}

/**
 * The tool list, prepared once per process.
 * Build it at startup, next to the token store, and call `register` from the
 * transport's per-request `buildServer`.
 */
export interface ToolTable<Ctx extends KitToolContext> {
  /** Registers the tools onto one (per-request) server and binds its host. */
  register(server: McpServer, ctx: Ctx): void;
  /** Forces the next register to re-read the compiled-plan directory. */
  invalidate(): void;
  stats(): ToolTableStats;
}

/** The directory's mtime, or -1 when it does not exist yet. */
function dirStamp(dir: string): number {
  try {
    return statSync(dir).mtimeMs;
  } catch {
    return -1;
  }
}

/**
 * Prepares the tool list once. The stateless HTTP transport still needs one
 * McpServer per POST — the SDK binds a server to one transport — but nothing
 * else about the list has to be rebuilt per request:
 *
 * - the invariants (prefix, unique names, [WRITE]) are checked here, once;
 * - the tool definitions and their zod schemas are the ones passed in, so a
 *   vendor that builds them once at startup builds them once in total;
 * - compiled plans are read from disk once, and re-read only when the
 *   directory's mtime changes (a plan added or removed on disk) or a plan is
 *   promoted or evicted in-process. Before this every POST re-read the
 *   directory on each request. A plan rewritten in place by another
 *   process is not seen until one of those happens; with learning off (bearer
 *   mode) the directory is never read at all.
 *
 * What still runs per request: filtering by the request context's
 * writesEnabled/learning flags and the SDK registerTool calls.
 */
export function createToolTable<Ctx extends KitToolContext>(
  options: RegisterAllOptions<Ctx>,
): ToolTable<Ctx> {
  const { profile, auditActor } = options;
  checkToolInvariants(options.tools, profile.prefix);
  const views = options.views ?? [];
  const viewSet: ViewSet<Ctx> | undefined =
    views.length === 0
      ? undefined
      : prepareViews<Ctx>(views, {
          prefix: profile.prefix,
          catalog: profile.index,
          reservedNames: options.tools.map((t) => t.name),
          appTools: viewCatalogTools(profile, views, { auditActor }),
          ...(profile.rateLimitOf === undefined ? {} : { rateLimitOf: profile.rateLimitOf }),
          ...(options.validateViewData === undefined
            ? {}
            : { validateData: options.validateViewData }),
          ...(options.refuseViewAnimation === undefined
            ? {}
            : { refuseAnimation: options.refuseViewAnimation }),
        });
  const primitiveNames = new Set(options.tools.map((t) => t.name));
  for (const view of views) {
    primitiveNames.add(view.name);
    for (const t of view.appTools ?? []) primitiveNames.add(t.name);
  }
  let cache: { dir: string; stamp: number; plans: CompiledPlan[] } | undefined;
  let servers = 0;
  let planLoads = 0;
  const invalidate = () => {
    cache = undefined;
  };

  const plansFor = (learning: LearningConfig): CompiledPlan[] => {
    if (!learning.enabled) return [];
    const stamp = dirStamp(learning.compiledDir);
    if (cache && cache.dir === learning.compiledDir && cache.stamp === stamp) return cache.plans;
    planLoads += 1;
    const plans = loadCompiled(learning);
    cache = { dir: learning.compiledDir, stamp, plans };
    return plans;
  };

  log.info("tool table prepared", { tools: options.tools.length });

  return {
    invalidate,
    stats: () => ({ servers, planLoads }),
    register(server, ctx) {
      servers += 1;
      const tools = options.tools
        .filter((t) => ctx.config.writesEnabled || !t.write)
        // With learning off (bearer mode), promote can only
        // refuse — listing it would offer every caller a tool that never works.
        .filter((t) => ctx.config.learning.enabled || t.name !== `${profile.prefix}_promote`);
      if (tools.length === 0 && viewSet === undefined) {
        server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
        return;
      }
      for (const tool of tools) registerVendorTool(server, tool, ctx, profile);
      viewSet?.register(server, { writesEnabled: ctx.config.writesEnabled, context: ctx });

      const handles = new Map<string, SdkTool>();
      const plans = new Map<string, CompiledPlan>();
      for (const plan of plansFor(ctx.config.learning)) {
        const op = profile.index.byId.get(plan.endpointId);
        if (!op) {
          log.warn("skipping compiled plan for unknown endpoint", {
            name: plan.name,
            endpointId: plan.endpointId,
          });
          continue;
        }
        // Never trust the file's own `write` flag — derive it from the
        // catalog, or a hand-authored plan claiming write:false could smuggle
        // a mutation past the read-only posture.
        plan.write = op.writes;
        if (plan.write && !ctx.config.writesEnabled) continue;
        if (primitiveNames.has(plan.name)) {
          log.warn("skipping compiled plan that shadows a primitive", { name: plan.name });
          continue;
        }
        try {
          registerCompiledPlan(server, plan, ctx, profile, auditActor, handles);
          plans.set(plan.name, plan);
        } catch (err) {
          // One bad plan must never take the server down.
          log.warn("skipping compiled plan that failed to register", {
            name: plan.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      ctx.host = bindHost(server, ctx, profile, auditActor, handles, plans, invalidate);
      log.debug(`registered ${tools.length} primitives + ${handles.size} compiled`, {
        writesEnabled: ctx.config.writesEnabled,
      });
    },
  };
}

/**
 * One-shot registration: builds a table and registers once. Kept for stdio
 * and for callers not yet on createToolTable; under the HTTP transport prefer
 * a process-wide table, or every POST re-reads the compiled-plan directory.
 */
export function registerAll<Ctx extends KitToolContext>(
  server: McpServer,
  ctx: Ctx,
  options: RegisterAllOptions<Ctx>,
): void {
  createToolTable(options).register(server, ctx);
}

/**
 * A tool table that is only the server's own registration. It adds
 * nothing: no prefix or [WRITE] invariants, no compaction budget, no
 * catalog, learning or view tools, so `tools/list` and every tool's output
 * are exactly what `register` produces. For a server with a hand-written
 * tool table that wants createKitServer's bootstrap without the
 * kit's tool layer. runHttp on its own never wraps tools either: its
 * buildServer returns whatever server the vendor built.
 */
export function passthroughToolTable<Ctx extends KitToolContext>(
  register: (server: McpServer, ctx: Ctx) => void,
): ToolTable<Ctx> {
  let servers = 0;
  return {
    register(server, ctx) {
      servers += 1;
      register(server, ctx);
    },
    invalidate() {},
    stats: () => ({ servers, planLoads: 0 }),
  };
}
