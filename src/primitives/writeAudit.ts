import type { CatalogOp } from "../catalog/types.js";
import { collectArgs } from "../catalog/execute.js";
import type { AuditActorFn } from "./compiled.js";
import type { KitToolContext, VendorProfile } from "./types.js";
import { executeHooksFor } from "./types.js";

/**
 * The audit entry for a catalog write, written BEFORE the write runs. Shared
 * by `<prefix>_call_write` and `<prefix>_view_write`, so a write from a view
 * leaves the same record as one from the model.
 *
 * The project id is read the way executeOp resolves it (nested args win over
 * the top-level field), or the log would name a different project than the
 * one actually written. A failed audit write throws, and the write never runs.
 */
export async function auditCatalogWrite<Ctx extends KitToolContext>(
  ctx: Ctx,
  profile: VendorProfile<Ctx>,
  auditActor: AuditActorFn<Ctx>,
  input: {
    tool: string;
    op: CatalogOp;
    args: Record<string, unknown>;
    extra?: Record<string, unknown>;
  },
): Promise<void> {
  const { op, args } = input;
  const nested = args.args as Record<string, unknown> | undefined;
  // Refuse conflicting scope before even the actor identity lookup can run.
  collectArgs(args, nested, executeHooksFor(profile, ctx).protectedContextKeys);
  const effectiveProjectId = String(nested?.project_id ?? args.project_id ?? "");
  ctx.audit({
    timestamp: new Date().toISOString(),
    tool: input.tool,
    projectId: effectiveProjectId
      ? (profile.auditProjectId?.(effectiveProjectId) ?? effectiveProjectId)
      : "",
    actor: await auditActor(ctx),
    params: {
      endpoint_id: op.id,
      method: op.method,
      path_args: Object.fromEntries(
        op.params
          .filter((param) => param.in === "path")
          .map((param) => [param.name, String(nested?.[param.name] ?? args[param.name] ?? "")])
          .filter(([, v]) => v !== ""),
      ),
      ...input.extra,
    },
  });
}
