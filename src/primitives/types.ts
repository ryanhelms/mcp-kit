import type { z } from "zod";
import type { CatalogIndex } from "../catalog/types.js";
import type { ExecuteHooks } from "../catalog/execute.js";
import type { SiteBinding } from "../catalog/site.js";
import type { RateLimit } from "../client/rate-limit.js";
import type { TokenSource } from "../auth/tokenSource.js";
import type { SampleFn } from "../learning/sample.js";
import type { CompiledPlan } from "../learning/types.js";
import type { LearningConfig } from "../learning/store.js";
import type { AuditWriter } from "../util/audit.js";

/** The slice of server config the kit's tools read. Vendors extend it. */
export interface KitServerConfig {
  writesEnabled: boolean;
  samplingEnabled: boolean;
  learning: LearningConfig;
  /** Env var named in writes-disabled refusals, e.g. FORMA_MCP_ENABLE_WRITES. */
  writesEnvVar: string;
}

/**
 * Server-side hooks a tool may use to change the registered tool list
 * (compiled tools). Bound in registerAll.
 */
export interface ToolHost {
  registerCompiled: (plan: CompiledPlan) => void;
  unregisterCompiled: (name: string) => void;
  findCompiled: (
    cluster_id: string | undefined,
    endpoint_id: string | undefined,
  ) => CompiledPlan | undefined;
}

/**
 * Everything the kit's tools need. A vendor's own ToolContext extends this
 * with its client/resolver, and its executeHooks closure reads them back.
 */
export interface KitToolContext {
  config: KitServerConfig;
  auth: TokenSource;
  /** Write-tool audit trail; logged before each write executes. */
  audit: AuditWriter;
  /** Injectable for tests; tools must use this, never global fetch. */
  fetchImpl: typeof fetch;
  host?: ToolHost | undefined;
  /** MCP sampling hook — asks the *client* model to classify a closed set. */
  sample?: SampleFn | undefined;
  /**
   * The site context bound to this request's caller. createKitServer
   * sets it when configured with `site`, and the kit's tools pass it to the
   * execute hooks themselves (executeHooksFor), so a server cannot forget it.
   */
  site?: SiteBinding | undefined;
}

/**
 * Shape-erased tool record stored in the registry. Handlers receive arguments
 * already validated by the MCP SDK against `inputSchema`.
 */
export interface RegisteredTool<Ctx extends KitToolContext = KitToolContext> {
  /** Tool name; must carry the vendor prefix (checked in registerAll). */
  name: string;
  title: string;
  /**
   * Model-facing description. Must state what the tool returns and when to
   * prefer it over sibling tools. Write tools must start with `[WRITE]`.
   */
  description: string;
  /**
   * The description used when the caller's writes are off, for a
   * read tool whose `description` points at a write tool that is then not
   * registered. Absent means `description` is right either way.
   */
  readOnlyDescription?: string;
  inputSchema: z.ZodRawShape;
  /** Write tools are only registered when writes are enabled. */
  write: boolean;
  handler: (args: Record<string, unknown>, ctx: Ctx) => Promise<unknown>;
}

interface ToolDefinition<Ctx extends KitToolContext, Shape extends z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  readOnlyDescription?: string;
  inputSchema: Shape;
  write?: boolean;
  handler: (args: z.infer<z.ZodObject<Shape>>, ctx: Ctx) => Promise<unknown>;
}

/** Preserves handler arg typing at the definition site, erases it for the registry. */
export function defineTool<Ctx extends KitToolContext, Shape extends z.ZodRawShape>(
  def: ToolDefinition<Ctx, Shape>,
): RegisteredTool<Ctx> {
  return {
    name: def.name,
    title: def.title,
    description: def.description,
    ...(def.readOnlyDescription === undefined
      ? {}
      : { readOnlyDescription: def.readOnlyDescription }),
    inputSchema: def.inputSchema,
    write: def.write ?? false,
    handler: def.handler as RegisteredTool<Ctx>["handler"],
  };
}

/**
 * Everything vendor-shaped about a server, declared once and handed to
 * createPrimitives/registerAll (the kit's {prefix, vendorLabel, …} config).
 */
export interface VendorProfile<Ctx extends KitToolContext = KitToolContext> {
  /** Tool-name prefix: "forma" → forma_call, forma_solve, … */
  prefix: string;
  /** Human vendor name for descriptions: "Autodesk Forma", "Procore". */
  vendorLabel: string;
  /** What a goal is, for the sampling system prompt: "a construction ask". */
  domainLabel?: string;
  /** The vendor's closed-world catalog. */
  index: CatalogIndex;
  /** Vendor scope fields spread into call/call_write/solve input schemas. */
  contextSchema: z.ZodRawShape;
  /** The names of those fields, in the order argKeys should record them. */
  contextKeys: readonly string[];
  /**
   * Context keys the sampler may never choose (always caller-owned), e.g.
   * forma's "region". Keys the caller actually supplied are always stripped
   * from inferred args regardless.
   */
  inferDeny?: readonly string[];
  /** The catalog execute hooks, derived from the vendor pieces in ctx. */
  executeHooks: (ctx: Ctx) => ExecuteHooks;
  /** Normalizes the audited project id (forma strips the b. prefix). */
  auditProjectId?: (value: string) => string;
  /** The vendor client's last-reported budget, for `_meta.rateLimit`. */
  rateLimitOf?: (ctx: Ctx) => RateLimit | undefined;
  /** Vendor tools (whoami, login, context listings) merged with the generated set. */
  extraTools: RegisteredTool<Ctx>[];
}

/**
 * The profile's execute hooks for one request, with the caller's
 * bound site added when the hooks do not name one. Every kit tool reads its
 * hooks through this.
 */
export function executeHooksFor<Ctx extends KitToolContext>(
  profile: Pick<VendorProfile<Ctx>, "executeHooks">,
  ctx: Ctx,
): ExecuteHooks {
  const hooks = profile.executeHooks(ctx);
  return hooks.site === undefined && ctx.site !== undefined ? { ...hooks, site: ctx.site } : hooks;
}
