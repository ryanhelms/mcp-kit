import { z } from "zod";
import { collectArgs, executeById, sendsBody } from "../catalog/execute.js";
import { catalogSketch, groups } from "../catalog/engine.js";
import { searchCatalog } from "../catalog/search.js";
import type { CatalogOp, HttpMethod } from "../catalog/types.js";
import { BUDGET_BYTES, MAX_BUDGET_BYTES, MIN_BUDGET_BYTES } from "../compaction/budget.js";
import { itemEnvelope, listEnvelope } from "../compaction/envelope.js";
import { MAX_FIELDS } from "../compaction/project.js";
import { slugCluster } from "../learning/intent.js";
import { evictLru, loadCompiled, saveCompiled } from "../learning/store.js";
import { validatePromote } from "../learning/validate.js";
import { McpKitError } from "../util/errors.js";
import { runCompiled, type AuditActorFn } from "./compiled.js";
import { recordAndHint, withHint } from "./recordIntent.js";
import { auditCatalogWrite } from "./writeAudit.js";
import {
  defineTool,
  type KitToolContext,
  type RegisteredTool,
  type VendorProfile,
  executeHooksFor,
} from "./types.js";

/**
 * The generated primitive set: list_endpoints, describe_endpoint, call,
 * call_write, solve, promote — the six whose logic is identical across
 * vendors. whoami, login and the vendor's context-listing tools arrive
 * through profile.extraTools, where vendor auth and identity genuinely
 * differ.
 */
/**
 * The body a read sends. A writes:false op whose method takes a body
 * (a POST search, say) is a read like any GET, and its body is the query. A
 * GET, or a DELETE that declares no body field, sends none, so a body there is refused rather than silently
 * dropped; a field the catalog declares `in: "body"` passed in args is refused
 * too, because args become query parameters and the vendor would never see it.
 */
export function readBody(
  op: CatalogOp,
  body: unknown,
  args: Record<string, unknown> | undefined,
  prefix: string,
): Record<string, unknown> | undefined {
  const inArgs = op.params.filter(
    (param) => param.in === "body" && args?.[param.name] !== undefined,
  );
  if (inArgs.length > 0) {
    throw new McpKitError(
      `${inArgs.map((param) => param.name).join(", ")} belong${inArgs.length === 1 ? "s" : ""} in body, not args, for ${op.id}.`,
      `Pass { body: { ${inArgs[0]!.name}: … } }. See ${prefix}_describe_endpoint.`,
    );
  }
  if (body === undefined) return undefined;
  if (!sendsBody(op)) {
    throw new McpKitError(
      `${op.id} is a ${op.method} and takes no body.`,
      "Pass its parameters in args instead.",
    );
  }
  return body as Record<string, unknown>;
}

/**
 * What the kit says instead of naming `<prefix>_call_write` when the
 * caller's writes are off, and so that tool is not registered for them.
 */
export const WRITES_NOT_AVAILABLE = "Writes are not available through this server.";

/**
 * Removes the catalog's "Use <prefix>_call_write…" sentence from an op's
 * description (catalog/build.ts writes one on every generated write op).
 */
function withoutCallWriteSentence(description: string, prefix: string): string {
  const sentence = new RegExp(`\\s*Use ${prefix}_call_write[^.]*\\.`, "g");
  return description.replace(sentence, "").trim();
}

export interface FactoryOptions<Ctx extends KitToolContext> {
  /** Best-effort actor identity for write audits; "unknown" is acceptable. */
  auditActor: AuditActorFn<Ctx>;
}

export function createPrimitives<Ctx extends KitToolContext>(
  profile: VendorProfile<Ctx>,
  options: FactoryOptions<Ctx>,
): RegisteredTool<Ctx>[] {
  const p = profile.prefix;
  const { index } = profile;

  const contextValues = (args: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const key of profile.contextKeys) {
      if (args[key] !== undefined) out[key] = args[key];
    }
    return out;
  };

  const suppliedContextKeys = (args: Record<string, unknown>): string[] =>
    profile.contextKeys.filter((key) => args[key] !== undefined && key !== "region");

  const listEndpoints = defineTool<Ctx, z.ZodRawShape>({
    name: `${p}_list_endpoints`,
    title: "List endpoints",
    description:
      `Looks up the ${profile.vendorLabel} REST catalog so you can infer an endpoint_id. ` +
      `With no group and no query, returns groups only (cheap sketch). Pass group or query to ` +
      `list operations. Then ${p}_describe_endpoint or ${p}_solve({ endpoint_id, cluster_id }). ` +
      "The server does not infer meaning from English.",
    inputSchema: {
      query: z
        .string()
        .optional()
        .describe(
          "Keywords matched against the operation's id, title, description, path, and group.",
        ),
      group: z
        .string()
        .optional()
        .describe(`Catalog group. One of: ${groups(index).join(", ")}. Omit to search all groups.`),
      method: z
        .enum(["GET", "POST", "PATCH", "PUT", "DELETE"])
        .optional()
        .describe("Restrict to one HTTP method. Omit for any."),
      writes: z
        .boolean()
        .optional()
        .describe("If true, only write operations; if false, only reads."),
      limit: z.number().int().min(1).max(100).default(20).describe("Max rows (default 20)."),
    },
    handler: async (args) => {
      const a = args as {
        query?: string;
        group?: string;
        method?: string;
        writes?: boolean;
        limit?: number;
      };
      if (!a.query && !a.group) {
        const rows = catalogSketch(index);
        return listEnvelope(rows, {
          total: rows.length,
          hint: "Pass group or query to list operations in a group.",
        });
      }
      // Groups are a closed set, like endpoint ids. A typo must not look
      // identical to a group that happens to be empty.
      if (a.group && !groups(index).includes(a.group)) {
        throw new McpKitError(
          `Unknown group "${a.group}".`,
          `Valid groups: ${groups(index).join(", ")}. Call ${p}_list_endpoints with no arguments for counts.`,
        );
      }
      const ranked = searchCatalog(index, {
        query: a.query,
        group: a.group,
        method: a.method as HttpMethod | undefined,
        writes: a.writes,
        limit: a.limit,
      });
      const rows = ranked.map((r) => ({
        endpoint_id: r.op.id,
        group: r.op.group,
        title: r.op.title,
        method: r.op.method,
        path: r.op.path,
        writes: r.op.writes,
      }));
      return listEnvelope(rows, {
        total: rows.length,
        hint: a.query
          ? undefined
          : `Pass query to search. Use ${p}_describe_endpoint for parameters.`,
      });
    },
  });

  const describeEndpoint = defineTool<Ctx, z.ZodRawShape>({
    name: `${p}_describe_endpoint`,
    title: "Describe endpoint",
    description:
      "Returns the full contract for one catalog endpoint_id: method, path, and every " +
      "path/query/body parameter (path and query go in args, body fields in body). Use " +
      `before ${p}_call when you are unsure which args to pass.`,
    inputSchema: {
      endpoint_id: z.string().describe(`Catalog id from ${p}_list_endpoints, e.g. 'issues.list'.`),
    },
    handler: async (args, ctx) => {
      const id = String((args as { endpoint_id: string }).endpoint_id);
      const op = index.byId.get(id);
      if (!op) {
        throw new McpKitError(
          `Unknown endpoint_id "${id}".`,
          `Search with ${p}_list_endpoints — endpoint ids are a closed world.`,
        );
      }
      // A write op names no tool when call_write is not registered.
      const unavailable = op.writes && !ctx.config.writesEnabled;
      return itemEnvelope({
        endpoint_id: op.id,
        group: op.group,
        title: op.title,
        description: unavailable ? withoutCallWriteSentence(op.description, p) : op.description,
        method: op.method,
        path: op.path,
        writes: op.writes,
        ...(op.ext === undefined ? {} : op.ext),
        params: op.params,
        call: unavailable ? null : op.writes ? `${p}_call_write` : `${p}_call`,
        ...(unavailable ? { note: WRITES_NOT_AVAILABLE } : {}),
      });
    },
  });

  const argsField = z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional()
    .describe(
      "Open map of remaining path/query parameters, e.g. { 'filter[status]': 'open', limit: 20 }.",
    );

  const readBodyField = z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "JSON body, only for a read whose method is not GET (e.g. a POST search). Its fields are " +
        "the params describe_endpoint lists with in: 'body'. Refused for a GET.",
    );

  const callDescription = (writes: string): string =>
    "Generic read against any catalog endpoint_id: a GET, or a read that takes a JSON body " +
    "(writes: false, e.g. a POST search). Pass path/query fields in args and body fields in " +
    "body — this is how one-off or heavily filtered reads stay possible without a new tool. " +
    `${writes} Find endpoint_id with ${p}_list_endpoints or ${p}_solve. For a ` +
    "*.get endpoint, detail: true returns the full record (no text cut, nested replies and " +
    "approvers kept, 32 KB budget); list endpoints are always compacted.";

  const call = defineTool<Ctx, z.ZodRawShape>({
    name: `${p}_call`,
    title: "Call endpoint (read)",
    description: callDescription(`Writes must go to ${p}_call_write.`),
    readOnlyDescription: callDescription(WRITES_NOT_AVAILABLE),
    inputSchema: {
      endpoint_id: z.string().describe("Catalog id, e.g. 'issues.list'."),
      ...profile.contextSchema,
      args: argsField,
      body: readBodyField,
      detail: z
        .boolean()
        .optional()
        .describe(
          "For a *.get endpoint, return the full record: free text is not cut, nested replies " +
            "and approvers are kept, and the budget is 32 KB. If even that is exceeded the " +
            "response has truncated: true. Ignored for list endpoints.",
        ),
      fields: z
        .array(z.string().min(1).max(200))
        .min(1)
        .max(MAX_FIELDS)
        .optional()
        .describe(
          "For programmatic callers that parse the JSON. Dot-paths to keep on each returned row " +
            "(or on the record of a *.get), e.g. ['id', 'status', 'assignee.name']. Paths name " +
            "keys as this tool returns them; a path through an array keeps it for every " +
            "element. Rows keep only these fields, so more of them fit the budget.",
        ),
      budget_bytes: z
        .number()
        .int()
        .min(MIN_BUDGET_BYTES)
        .max(MAX_BUDGET_BYTES)
        .optional()
        .describe(
          `For programmatic callers that parse the JSON. Response budget in bytes, up to ` +
            `${MAX_BUDGET_BYTES} (default ${BUDGET_BYTES}). Rows past it are dropped from the ` +
            "tail and the response says truncated: true. Leave unset when reading the answer " +
            "yourself.",
        ),
    },
    handler: async (rawArgs, ctx) => {
      const args = rawArgs as Record<string, unknown> & { endpoint_id: string };
      const op = index.byId.get(args.endpoint_id);
      if (!op) {
        throw new McpKitError(
          `Unknown endpoint_id "${args.endpoint_id}".`,
          `Search with ${p}_list_endpoints — endpoint ids are a closed world.`,
        );
      }
      // writes, not the method, is what makes an op a write.
      if (op.writes) {
        throw new McpKitError(
          `${args.endpoint_id} is a ${op.method} write, not a read.`,
          ctx.config.writesEnabled
            ? `Use ${p}_call_write (requires ${ctx.config.writesEnvVar}=true).`
            : WRITES_NOT_AVAILABLE,
        );
      }
      const body = readBody(op, args.body, args.args as Record<string, unknown> | undefined, p);
      const result = (await executeById(
        index,
        args.endpoint_id,
        { ...contextValues(args), args: args.args },
        executeHooksFor(profile, ctx),
        body,
        {
          detail: args.detail === true,
          ...(Array.isArray(args.fields) ? { fields: args.fields as string[] } : {}),
          ...(typeof args.budget_bytes === "number" ? { budgetBytes: args.budget_bytes } : {}),
        },
      )) as Record<string, unknown>;
      const hint = recordAndHint(ctx, index, {
        endpointId: args.endpoint_id,
        argKeys: [
          ...Object.keys((args.args as Record<string, unknown> | undefined) ?? {}),
          ...suppliedContextKeys(args),
        ],
      });
      return withHint(result, hint);
    },
  });

  const callWrite = defineTool<Ctx, z.ZodRawShape>({
    name: `${p}_call_write`,
    title: "Call endpoint (write)",
    write: true,
    description:
      `[WRITE] Generic POST/PATCH/PUT/DELETE against a catalog endpoint_id. Side effects are ` +
      `visible to other ${profile.vendorLabel} users and may notify them. DELETE requires ` +
      `confirm=true. Writes are never auto-executed by ${p}_solve and never auto-promoted.`,
    inputSchema: {
      endpoint_id: z.string().describe("Write catalog id, e.g. 'issues.create'."),
      ...profile.contextSchema,
      args: argsField,
      body: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          "JSON body for POST/PATCH/PUT, and for a DELETE whose endpoint declares body fields. Shape depends on the endpoint.",
        ),
      confirm: z
        .boolean()
        .default(false)
        .describe("Required true for DELETE. Ignored for other methods."),
    },
    handler: async (rawArgs, ctx) => {
      const args = rawArgs as Record<string, unknown> & {
        endpoint_id: string;
        body?: Record<string, unknown>;
        confirm?: boolean;
      };
      const op = index.byId.get(args.endpoint_id);
      if (!op) {
        throw new McpKitError(
          `Unknown endpoint_id "${args.endpoint_id}".`,
          `Search with ${p}_list_endpoints (writes=true).`,
        );
      }
      if (!op.writes) {
        throw new McpKitError(`${args.endpoint_id} is a read. Use ${p}_call.`);
      }
      if (op.method === "DELETE" && !args.confirm) {
        throw new McpKitError(
          "DELETE requires confirm=true.",
          `Re-call ${p}_call_write with confirm=true if you intend to delete.`,
        );
      }
      // Audit before executing (shared with <prefix>_view_write).
      await auditCatalogWrite(ctx, profile, options.auditActor, {
        tool: `${p}_call_write`,
        op,
        args,
      });
      return executeById(
        index,
        args.endpoint_id,
        { ...contextValues(args), args: args.args },
        executeHooksFor(profile, ctx),
        args.body,
      );
    },
  });

  function sketchEnvelope(extra?: Record<string, unknown>) {
    return {
      ...listEnvelope(catalogSketch(index), {
        hint:
          `Infer endpoint_id from this group sketch (or ${p}_list_endpoints with a group/query), ` +
          `then call ${p}_solve again with endpoint_id + cluster_id. The server will not pick ` +
          "an endpoint from English.",
      }),
      ...extra,
    };
  }

  async function executeInferredRead(
    args: Record<string, unknown> & { goal: string; endpoint_id?: string | undefined },
    ctx: Ctx,
    cluster: string | undefined,
  ): Promise<Record<string, unknown>> {
    const id = args.endpoint_id;
    if (!id) return sketchEnvelope() as Record<string, unknown>;
    const op = index.byId.get(id);
    if (!op) {
      throw new McpKitError(
        `Unknown endpoint_id "${id}".`,
        `Use ${p}_list_endpoints. Do not invent ids — the catalog is a closed world.`,
      );
    }
    if (op.writes) {
      throw new McpKitError(
        `${id} is a ${op.method} write, not a read.`,
        ctx.config.writesEnabled
          ? `Use ${p}_call_write. ${p}_solve never mutates.`
          : `${p}_solve never mutates. ${WRITES_NOT_AVAILABLE}`,
      );
    }
    const body = readBody(op, args.body, args.args as Record<string, unknown> | undefined, p);
    const result = (await executeById(
      index,
      id,
      { ...contextValues(args), args: args.args },
      executeHooksFor(profile, ctx),
      body,
    )) as Record<string, unknown>;
    const argKeys = [
      ...Object.keys((args.args as Record<string, unknown> | undefined) ?? {}),
      ...suppliedContextKeys(args),
    ];
    const hint = recordAndHint(ctx, index, {
      goal: args.goal,
      cluster_id: cluster,
      endpointId: id,
      argKeys,
    });
    return withHint(
      {
        ...result,
        resolved: {
          endpoint_id: op.id,
          title: op.title,
          cluster_id: cluster ?? slugCluster(op.id),
        },
      },
      hint,
    );
  }

  const solveDescription = (writes: string): string =>
    `Execute an inferred ${profile.vendorLabel} read (a GET, or a writes: false op with a body). You infer endpoint_id and cluster_id ` +
    `(via ${p}_list_endpoints / ${p}_describe_endpoint or an existing compiled tool). Passing ` +
    "only a goal returns a catalog sketch — the server does not tokenize English to pick an " +
    `endpoint. ${writes} After enough matching ` +
    `cluster_id hits, promote_hint includes a skeleton for ${p}_promote.`;

  const solve = defineTool<Ctx, z.ZodRawShape>({
    name: `${p}_solve`,
    title: "Solve a goal",
    description: solveDescription(`Writes are never executed here (use ${p}_call_write).`),
    readOnlyDescription: solveDescription(
      `Writes are never executed here. ${WRITES_NOT_AVAILABLE}`,
    ),
    inputSchema: {
      goal: z
        .string()
        .min(1)
        .describe("Original ask, for the log only. Not used to choose an endpoint."),
      endpoint_id: z
        .string()
        .optional()
        .describe("Catalog id you inferred, e.g. issues.list. Required to execute."),
      cluster_id: z
        .string()
        .optional()
        .describe("Snake_case intent slug, e.g. list_open_issues. Used to cluster and promote."),
      ...profile.contextSchema,
      args: argsField,
      body: readBodyField,
      confidence: z
        .enum(["high", "medium", "low"])
        .optional()
        .describe("Your confidence in endpoint_id. low skips compiled auto-execute."),
    },
    handler: async (rawArgs, ctx) => {
      const args = rawArgs as Record<string, unknown> & {
        goal: string;
        endpoint_id?: string;
        cluster_id?: string;
        confidence?: string;
      };
      // Validate before compiled binding or sampling can discard the caller's
      // original context. Keep this outside sampling's best-effort catch.
      const callArgs = collectArgs(
        contextValues(args),
        args.args as Record<string, unknown> | undefined,
        executeHooksFor(profile, ctx).protectedContextKeys,
      );
      const cluster = args.cluster_id ? slugCluster(args.cluster_id) : undefined;
      const compiled = ctx.host?.findCompiled(cluster, args.endpoint_id);
      if (compiled && args.confidence !== "low") {
        const result = (await runCompiled(compiled, callArgs, ctx, profile, options.auditActor, {
          readsOnly: true,
        })) as Record<string, unknown>;
        return { ...result, used_tool: compiled.name, cluster_id: compiled.cluster };
      }
      if (compiled && args.confidence === "low") {
        return {
          data: {
            use_tool: compiled.name,
            cluster_id: compiled.cluster,
            endpoint_id: compiled.endpointId,
            params: compiled.params.map((param) => param.name),
          },
          truncated: false,
          hint: `A compiled tool already covers this intent. Call ${compiled.name}.`,
        };
      }

      if (args.endpoint_id) {
        return executeInferredRead(args, ctx, cluster);
      }

      if (ctx.config.samplingEnabled && ctx.sample) {
        try {
          // Sampling stays on GETs: an inferred call carries args only, and a
          // read whose body is its query cannot be built from them.
          const ranked = searchCatalog(index, {
            query: args.goal,
            method: "GET",
            writes: false,
            limit: 12,
          });
          const candidates = ranked.map((r) => ({
            endpoint_id: r.op.id,
            title: r.op.title,
            path: r.op.path,
          }));
          const scope: Record<string, string | undefined> = {};
          for (const key of profile.contextKeys) {
            const v = args[key];
            scope[key] = v === undefined ? undefined : String(v);
          }
          const inferred = await ctx.sample({ goal: args.goal, scope, candidates });
          const allowed = new Set(candidates.map((c) => c.endpoint_id));
          const id =
            inferred.endpoint_id && allowed.has(inferred.endpoint_id) ? inferred.endpoint_id : null;
          if (id && inferred.confidence === "high") {
            // The caller's scope is authoritative. Inference is derived from
            // untrusted goal text — a sampled project_id would silently
            // redirect the call (collectArgs lets the nested map win).
            const inferredArgs = { ...inferred.args };
            for (const key of profile.contextKeys) {
              if (args[key] !== undefined) delete inferredArgs[key];
            }
            for (const key of profile.inferDeny ?? []) delete inferredArgs[key];
            // NOT awaited, deliberately. Awaiting here would put the HTTP call
            // inside this try, so a real 401/403/404 would land in the catch
            // below and come back as a bland catalog sketch — hiding an auth
            // failure. Returning the promise lets those errors propagate to
            // wrapHandler, which reports them. Do not "tidy" this into await.
            return executeInferredRead(
              {
                ...contextValues(args),
                goal: args.goal,
                endpoint_id: id,
                args: { ...inferredArgs, ...((args.args as Record<string, unknown>) ?? {}) },
              },
              ctx,
              inferred.cluster_id ? slugCluster(inferred.cluster_id) : cluster,
            );
          }
          return sketchEnvelope({ inference: { ...inferred, endpoint_id: id } });
        } catch {
          return sketchEnvelope();
        }
      }

      return sketchEnvelope();
    },
  });

  const paramSchema = z.object({
    name: z.string().describe("snake_case parameter name, e.g. project_id."),
    type: z.enum(["string", "number", "boolean"]).describe("Primitive JSON type."),
    required: z.boolean().describe("Whether the caller must supply this field."),
    describe: z.string().describe("One-line description the next model will read."),
  });

  const promote = defineTool<Ctx, z.ZodRawShape>({
    name: `${p}_promote`,
    title: "Promote a compiled tool",
    description:
      "Registers a compiled MCP tool from an LLM-authored generic plan. Call this when " +
      `${p}_solve / ${p}_call returned promote_hint. Infer params from the traces: values ` +
      "that varied become parameters; stable intent goes in the tool name. Max 6 primitive " +
      "params. Do not hard-code ids. The new tool appears in tools/list immediately.",
    inputSchema: {
      name: z
        .string()
        .describe(`New tool name, e.g. ${p}_list_open_issues. Must start with ${p}_.`),
      title: z.string().optional().describe("Short human title."),
      description: z
        .string()
        .describe("Model-facing description: what it returns and that it is a compiled shortcut."),
      endpoint_id: z.string().describe("Catalog id this plan executes, e.g. issues.list."),
      cluster_id: z.string().describe("Snake_case intent slug from solve, e.g. list_open_issues."),
      params: z
        .array(paramSchema)
        .max(6)
        .describe("Generic parameter list you inferred (typically a scope id, maybe a filter)."),
      arg_template: z
        .record(z.string(), z.string())
        .describe(
          "Maps catalog args to $param placeholders, e.g. " +
            "{ project_id: '$project_id', 'filter[status]': 'open' }.",
        ),
    },
    handler: async (rawArgs, ctx) => {
      const args = rawArgs as Record<string, unknown> & {
        name: string;
        title?: string;
        description: string;
        endpoint_id: string;
        cluster_id: string;
        params: z.infer<typeof paramSchema>[];
        arg_template: Record<string, string>;
      };
      const learning = ctx.config.learning;
      if (!learning.enabled) {
        throw new McpKitError(
          "Learning is disabled on this deployment, so compiled tools cannot be promoted.",
          "Promotion is available on single-operator deployments (stdio or local HTTP).",
        );
      }
      const plan = validatePromote(
        {
          name: args.name,
          title: args.title,
          description: args.description,
          endpoint_id: args.endpoint_id,
          cluster_id: args.cluster_id,
          params: args.params,
          arg_template: args.arg_template,
        },
        {
          learning,
          index,
          reservedToolNames: reservedNames,
          contextKeys: profile.contextKeys,
          writesEnabled: ctx.config.writesEnabled,
          writesEnvVar: ctx.config.writesEnvVar,
        },
      );
      const existing = loadCompiled(learning);
      if (existing.some((plan2) => plan2.name === plan.name)) {
        throw new McpKitError(
          `Tool ${plan.name} is already compiled.`,
          "Pick a new name or keep using the existing tool.",
        );
      }
      if (!ctx.host) {
        throw new McpKitError(
          "The server host is not bound, so the tool cannot be registered.",
          "Restart the MCP server and try again.",
        );
      }
      const evicted = evictLru(learning, existing);
      if (evicted) ctx.host.unregisterCompiled(evicted.name);
      // Register FIRST, persist only on success. Writing the plan before the
      // SDK accepts the registration would leave a poison file that fails every
      // subsequent startup, with no way to recover from inside the product.
      ctx.host.registerCompiled(plan);
      try {
        saveCompiled(learning, plan);
      } catch (err) {
        ctx.host.unregisterCompiled(plan.name);
        throw new McpKitError(
          `Registered ${plan.name} but could not persist it: ${
            err instanceof Error ? err.message : String(err)
          }`,
          "The tool has been rolled back. Check permissions on the compiled-plan directory.",
        );
      }
      return itemEnvelope({
        name: plan.name,
        endpoint_id: plan.endpointId,
        params: plan.params.map((param) => param.name),
        evicted: evicted?.name ?? null,
      });
    },
  });

  const generated = [listEndpoints, describeEndpoint, call, callWrite, solve, promote];
  const tools = [...generated, ...profile.extraTools];
  const reservedNames = tools.map((t) => t.name);
  return tools;
}
