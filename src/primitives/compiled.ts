import { z } from "zod";
import { collectArgs, executeOp } from "../catalog/execute.js";
import { isEnvelope } from "../compaction/envelope.js";
import { applyBudget, budgetOf } from "../compaction/budget.js";
import { touchPlan } from "../learning/store.js";
import type { CompiledPlan } from "../learning/types.js";
import { McpKitError } from "../util/errors.js";
import { log } from "../util/logger.js";
import type { KitToolContext, VendorProfile } from "./types.js";
import { executeHooksFor } from "./types.js";

const TEMPLATE_REF = /\$([a-z][a-z0-9_]*)/g;

export function bindTemplate(
  template: Record<string, string>,
  args: Record<string, unknown>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(template)) {
    const refs = [...value.matchAll(TEMPLATE_REF)].map((m) => m[1]);
    // An optional param the caller omitted must drop its key entirely:
    // `filter[status]=` is an empty filter to most APIs, not the absence of
    // one. Literal values (no $ref) and partially bound values still bind —
    // and a blank path segment is rejected by interpolatePath before any HTTP.
    if (refs.length > 0 && refs.every((name) => name !== undefined && args[name] == null)) {
      continue;
    }
    out[key] = value.replace(TEMPLATE_REF, (_, name: string) =>
      args[name] == null ? "" : String(args[name]),
    );
  }
  // Caller-supplied extras (e.g. region) pass through when not templated.
  for (const [key, value] of Object.entries(args)) {
    if (out[key] === undefined && value != null && typeof value !== "object") {
      out[key] = String(value);
    }
  }
  return out;
}

export function planInputSchema(
  plan: CompiledPlan,
  contextSchema: z.ZodRawShape = {},
  protectedContextKeys?: ReadonlySet<string>,
): z.ZodRawShape {
  const shape: Record<string, z.ZodRawShape[string]> = {};
  for (const p of plan.params) {
    const base = p.type === "number" ? z.number() : p.type === "boolean" ? z.boolean() : z.string();
    const described = base.describe(p.describe);
    shape[p.name] = p.required ? described : described.optional();
  }
  // A literal template may omit context from its params. The SDK must retain
  // caller context so runCompiled can detect a conflict instead of stripping it.
  for (const key of protectedContextKeys ?? []) {
    if (!Object.hasOwn(shape, key)) {
      shape[key] = contextSchema[key] ?? z.union([z.string(), z.number(), z.boolean()]).optional();
    }
  }
  return shape;
}

export interface RunCompiledOptions {
  /** Refuse write plans — set by solve, which must never mutate. */
  readsOnly?: boolean;
}

/** Best-effort actor identity for the audit trail; never blocks a write. */
export type AuditActorFn<Ctx extends KitToolContext> = (ctx: Ctx) => Promise<string>;

export async function runCompiled<Ctx extends KitToolContext>(
  plan: CompiledPlan,
  args: Record<string, unknown>,
  ctx: Ctx,
  profile: VendorProfile<Ctx>,
  auditActor: AuditActorFn<Ctx>,
  opts: RunCompiledOptions = {},
): Promise<unknown> {
  const op = profile.index.byId.get(plan.endpointId);
  const prefix = profile.prefix;
  if (!op) {
    throw new McpKitError(
      `Compiled tool ${plan.name} points at missing endpoint ${plan.endpointId}.`,
      "The catalog changed. Re-promote this shortcut.",
    );
  }
  if (op.writes && !ctx.config.writesEnabled) {
    throw new McpKitError(
      `${plan.name} wraps the write endpoint ${op.id}, but writes are disabled.`,
      `Set ${ctx.config.writesEnvVar}=true to enable writes.`,
    );
  }
  if (op.writes && opts.readsOnly) {
    throw new McpKitError(
      `${plan.name} wraps the write endpoint ${op.id}; ${prefix}_solve never mutates.`,
      `Call ${plan.name} directly, or use ${prefix}_call_write — both audit the write first.`,
    );
  }
  const bound = bindTemplate(plan.argTemplate, args);
  const hooks = executeHooksFor(profile, ctx);
  collectArgs(args, bound, hooks.protectedContextKeys);
  if (op.method === "DELETE" && args.confirm !== true) {
    throw new McpKitError(
      `${plan.name} performs a DELETE and requires confirm=true.`,
      "Re-call it with confirm=true if you intend to delete.",
    );
  }
  // Every write is audited before it executes, on EVERY path — not just
  // through the call_write primitive.
  if (op.writes) {
    const projectId = bound.project_id ?? "";
    ctx.audit({
      timestamp: new Date().toISOString(),
      tool: plan.name,
      projectId: projectId ? (profile.auditProjectId?.(projectId) ?? projectId) : "",
      actor: await auditActor(ctx),
      params: { endpoint_id: op.id, method: op.method, compiled: true },
    });
  }
  const result = await executeOp(op, bound, hooks);
  try {
    touchPlan(ctx.config.learning, plan);
  } catch {
    // disk touch is best-effort
  }
  return result;
}

/** Shared MCP handler wrapper: budget guard, clean errors, stderr logging. */
export function wrapHandler<Ctx extends KitToolContext>(
  name: string,
  run: (args: Record<string, unknown>, ctx: Ctx) => Promise<unknown>,
  ctx: Ctx,
  profile: VendorProfile<Ctx>,
) {
  return async (args: Record<string, unknown>) => {
    /* The vendor's remaining budget, on every result.
     *
     * Read AFTER the handler runs, so it reflects the calls this tool just
     * made rather than the previous one's leftovers. It goes on the FAILURE
     * paths too, and that is the point: the answer a caller most needs the
     * budget from is the one that just failed because the budget ran out.
     *
     * `_meta` is the MCP result's own extension point, so this adds no field a
     * client could mistake for tool output and none the model reads. */
    const meta = (truncated = false) => {
      const out: Record<string, unknown> = {};
      const rateLimit = profile.rateLimitOf?.(ctx);
      if (rateLimit !== undefined) out.rateLimit = rateLimit;
      // A caller that renders the record (a
      // host's record view) reads this rather than parsing the text to
      // learn it was cut.
      if (truncated) out.truncated = true;
      return Object.keys(out).length === 0 ? {} : { _meta: out };
    };
    // One line per tool call, read or write, ok or not. The request id
    // rides on it from the request context; the person is the host's to
    // log against the same id (the kit cannot name a caller from a token).
    const started = performance.now();
    const done = (ok: boolean) =>
      log.info("tool call", {
        tool: name,
        ok,
        durationMs: Math.round(performance.now() - started),
      });
    try {
      // A caller-declared budget rides on the envelope;
      // everything else, the model path included, gets the 8 KB default.
      const raw = await run(args, ctx);
      const result = applyBudget(raw, budgetOf(raw));
      done(true);
      return {
        ...meta(isEnvelope(result) && result.truncated),
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
      };
    } catch (err) {
      done(false);
      if (err instanceof McpKitError) {
        return {
          ...meta(),
          isError: true,
          content: [{ type: "text" as const, text: err.toDisplay() }],
        };
      }
      log.error(`tool ${name} failed`, {
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      });
      return {
        ...meta(),
        isError: true,
        content: [
          {
            type: "text" as const,
            text: `Internal error in ${name}. Details were logged to stderr.`,
          },
        ],
      };
    }
  };
}
