/* <prefix>_view_fetch and <prefix>_view_write (Proxy).
 *
 * A view on a catalog server pages, filters and drills down through one
 * generated app-only tool instead of per-server code. It is a protection
 * proxy over the catalog: the subject is the same executeById that
 * <prefix>_call runs, and what the proxy adds is the allowlist. A view reaches
 * only the endpoints it declared in defineView({ endpoints }), and every call
 * runs as the caller (the request's TokenSource), carries the vendor's
 * rate-limit budget on `_meta` (the apps layer adds it), is audited first and
 * fits the view's UI budget, with a cursor for the rest.
 *
 * Exposing <prefix>_call to apps instead would let any view read anything in
 * the catalog. The declared list is part of each view's review.
 *
 * `view` arrives from the view, so it is the view's own claim. Both tools
 * carry CALLING_VIEW_ARG_META_KEY on `view`, and a host that honours it
 * overwrites the argument with the view whose frame made the call. The
 * declared list binds a view only when the host honours that key. Without
 * it, the bound is the server's union of declared endpoints: a script in one
 * view can name another view and reach that view's endpoints.
 *
 * Writes a view declares (writeEndpoints) go through <prefix>_view_write: the
 * catalog's own write path, audited before the write, confirm=true on DELETE,
 * registered only while writes are enabled.
 */
// The same zod as the rest of the primitives: view_fetch spreads the vendor
// profile's contextSchema into its input, so both must come from one copy.
import { z } from "zod";
import { CALLING_VIEW_ARG_META_KEY } from "../apps/contract/index.js";
import type { AnyView, AppToolDefinition } from "../apps/types.js";
import { UI_BUDGET_BYTES } from "../apps/budget.js";
import { CURSOR_PARAM_DESCRIPTION } from "../catalog/build.js";
import { collectArgs, executeById, isDetailRead, type ExecuteHooks } from "../catalog/execute.js";
import { groupPaginatorFor } from "../catalog/groups.js";
import type { CatalogOp } from "../catalog/types.js";
import { applyBudget, clampBudget } from "../compaction/budget.js";
import { isEnvelope } from "../compaction/envelope.js";
import { MAX_FIELDS } from "../compaction/project.js";
import { McpKitError } from "../util/errors.js";
import type { AuditActorFn } from "./compiled.js";
import { readBody } from "./factory.js";
import type { KitToolContext, VendorProfile } from "./types.js";
import { executeHooksFor } from "./types.js";
import { auditCatalogWrite } from "./writeAudit.js";

/** Asks the host to overwrite `view` with the view whose frame made the call. */
const CALLING_VIEW_META = { [CALLING_VIEW_ARG_META_KEY]: "view" } as const;

/** The longest kit cursor accepted. A cursor is an endpoint, its args and an offset. */
export const MAX_VIEW_CURSOR_CHARS = 4096;

interface ViewCursor {
  /** endpoint id */
  e: string;
  /** the flattened args of the upstream request */
  a: Record<string, string>;
  /** rows of that upstream page already shown */
  s: number;
  /** the JSON body of a read that takes one; absent for a GET */
  b?: Record<string, unknown>;
}

/** Encodes the kit cursor: where in one upstream page the next answer starts. */
export function encodeViewCursor(cursor: ViewCursor): string {
  return Buffer.from(JSON.stringify({ v: 1, ...cursor }), "utf8").toString("base64url");
}

/**
 * Decodes a kit cursor. It arrives from the (untrusted) view, so its shape is
 * checked and its endpoint is re-checked against the view's declared list by
 * the caller, exactly as an endpoint_id passed directly would be.
 */
export function decodeViewCursor(text: string): ViewCursor {
  const invalid = () =>
    new McpKitError("Invalid cursor.", "Pass back the nextCursor of an earlier answer unchanged.");
  if (text.length > MAX_VIEW_CURSOR_CHARS) throw invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    throw invalid();
  }
  const c = parsed as { v?: unknown; e?: unknown; a?: unknown; s?: unknown; b?: unknown } | null;
  if (
    c === null ||
    typeof c !== "object" ||
    c.v !== 1 ||
    typeof c.e !== "string" ||
    typeof c.s !== "number" ||
    !Number.isInteger(c.s) ||
    c.s < 0 ||
    typeof c.a !== "object" ||
    c.a === null ||
    Array.isArray(c.a) ||
    !Object.values(c.a).every((v) => typeof v === "string") ||
    (c.b !== undefined && (typeof c.b !== "object" || c.b === null || Array.isArray(c.b)))
  ) {
    throw invalid();
  }
  return {
    e: c.e,
    a: c.a as Record<string, string>,
    s: c.s,
    ...(c.b === undefined ? {} : { b: c.b as Record<string, unknown> }),
  };
}

/**
 * Where an op takes its vendor cursor back. Its paginator says,
 * when it has one; otherwise the param cursorPagingParams made. Undefined
 * when neither names one: the view then needs its own `nextArgs`.
 */
export function upstreamCursorOf(
  op: CatalogOp,
  hooks: Pick<ExecuteHooks, "paginatorFor">,
): { param: string; in: "args" | "body" } | undefined {
  const paginator = groupPaginatorFor(op) ?? hooks.paginatorFor?.(op);
  if (paginator)
    return { param: paginator.cursorParam, in: paginator.in === "body" ? "body" : "args" };
  const param = op.params.find(
    (p) => p.describe === CURSOR_PARAM_DESCRIPTION && (p.in === "query" || p.in === "body"),
  );
  return param ? { param: param.name, in: param.in === "body" ? "body" : "args" } : undefined;
}

/** The output schema of <prefix>_view_fetch (contract: ViewFetchResult). */
export const VIEW_FETCH_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    endpoint_id: { type: "string" },
    data: {},
    count: { type: "number" },
    total: { type: "number" },
    truncated: { type: "boolean" },
    nextCursor: { type: "string" },
    upstreamNextCursor: { type: "string" },
    upstreamCursorParam: { type: "string" },
    upstreamCursorIn: { type: "string", enum: ["args", "body"] },
    hint: { type: "string" },
  },
  required: ["endpoint_id", "data", "truncated"],
} as const;

const VIEW_WRITE_OUTPUT_SCHEMA = {
  type: "object",
  properties: { endpoint_id: { type: "string" }, data: {} },
  required: ["endpoint_id", "data"],
} as const;

export interface ViewCatalogToolOptions<Ctx extends KitToolContext> {
  auditActor: AuditActorFn<Ctx>;
}

/**
 * The generated app tools for a catalog server's views: `<prefix>_view_fetch`
 * when any view declares `endpoints`, `<prefix>_view_write` when any declares
 * `writeEndpoints`. createToolTable adds them; a server need not call this.
 */
export function viewCatalogTools<Ctx extends KitToolContext>(
  profile: VendorProfile<Ctx>,
  views: readonly AnyView[],
  options: ViewCatalogToolOptions<Ctx>,
): AppToolDefinition<Ctx>[] {
  const p = profile.prefix;
  const byName = new Map(views.map((v) => [v.name, v]));
  const tools: AppToolDefinition<Ctx>[] = [];

  const viewOf = (name: unknown): AnyView => {
    const view = typeof name === "string" ? byName.get(name) : undefined;
    if (!view) {
      throw new McpKitError(
        `Unknown view "${String(name)}".`,
        "Pass the calling view's model tool name as view.",
      );
    }
    return view;
  };

  const declared = (view: AnyView, id: string, list: "endpoints" | "writeEndpoints"): CatalogOp => {
    if (!(view[list] ?? []).includes(id)) {
      throw new McpKitError(
        `Endpoint "${id}" is not declared by view ${view.name}.`,
        `A view reaches only the ${list} it declares in defineView.`,
      );
    }
    const op = profile.index.byId.get(id);
    if (!op) throw new McpKitError(`Unknown endpoint_id "${id}".`);
    return op;
  };

  const contextValues = (args: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const key of profile.contextKeys) if (args[key] !== undefined) out[key] = args[key];
    return out;
  };

  const argsField = z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional()
    .describe("Path and query parameters, as for the catalog's call tool.");

  if (views.some((v) => (v.endpoints ?? []).length > 0)) {
    tools.push({
      name: `${p}_view_fetch`,
      title: "View fetch (app only)",
      description:
        `App-only. Reads one ${profile.vendorLabel} catalog endpoint that the calling view ` +
        "declared, as the signed-in person, for paging, filtering and drill-down inside the " +
        "view. Answers within the view's UI budget; pass nextCursor back for the rest of a page.",
      inputSchema: {
        view: z.string().min(1).max(200).describe("The calling view's model tool name."),
        endpoint_id: z
          .string()
          .optional()
          .describe("A catalog endpoint the view declared. Ignored with cursor."),
        ...profile.contextSchema,
        args: argsField,
        body: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "JSON body, only for a declared read whose method is not GET (e.g. a POST search). " +
              "Ignored with cursor, which carries the body of the read it continues.",
          ),
        cursor: z
          .string()
          .max(MAX_VIEW_CURSOR_CHARS)
          .optional()
          .describe("The nextCursor of an earlier answer."),
        fields: z.array(z.string().min(1).max(200)).min(1).max(MAX_FIELDS).optional(),
      },
      outputSchema: VIEW_FETCH_OUTPUT_SCHEMA,
      // The host names the calling view; see the header.
      meta: CALLING_VIEW_META,
      run: async (raw, ctx) => {
        const args = raw as Record<string, unknown>;
        const view = viewOf(args.view);
        const cursor = typeof args.cursor === "string" ? decodeViewCursor(args.cursor) : undefined;
        const endpointId =
          cursor?.e ?? (typeof args.endpoint_id === "string" ? args.endpoint_id : "");
        if (endpointId === "") {
          throw new McpKitError("Pass endpoint_id, or a cursor from an earlier answer.");
        }
        const op = declared(view, endpointId, "endpoints");
        // Defence in depth: the invariants already refuse a declared write.
        // writes, not the method, decides it: a POST search is a read.
        if (op.writes) {
          throw new McpKitError(`${op.id} is a ${op.method} write; ${p}_view_fetch only reads.`);
        }
        const body = cursor
          ? cursor.b
          : readBody(op, args.body, args.args as Record<string, unknown> | undefined, p);
        const hooks = executeHooksFor(profile, ctx);
        const supplied = collectArgs(
          contextValues(args),
          args.args as Record<string, unknown> | undefined,
          hooks.protectedContextKeys,
        );
        if (cursor) {
          collectArgs(supplied, cursor.a, hooks.protectedContextKeys);
          // A cursor replaces the whole map. It must not silently drop an
          // explicit scope either; unrelated filters keep cursor precedence.
          for (const key of hooks.protectedContextKeys ?? []) {
            if (Object.hasOwn(supplied, key) && !Object.hasOwn(cursor.a, key)) {
              throw new McpKitError(
                `Cursor drops protected context "${key}".`,
                "Use a cursor for the supplied context.",
              );
            }
          }
        }
        const flat = cursor?.a ?? supplied;
        await ctx.audit({
          timestamp: new Date().toISOString(),
          tool: `${p}_view_fetch`,
          projectId: flat.project_id
            ? (profile.auditProjectId?.(flat.project_id) ?? flat.project_id)
            : "",
          actor: await options.auditActor(ctx),
          params: { view: view.name, endpoint_id: op.id, method: op.method, origin: "app" },
        });
        const env = await executeById(profile.index, op.id, flat, hooks, body, {
          detail: isDetailRead(op),
          ...(Array.isArray(args.fields) ? { fields: args.fields as string[] } : {}),
        });
        if (!isEnvelope(env)) {
          return {
            summary: `Read ${op.id}.`,
            data: { endpoint_id: op.id, data: env, truncated: false },
          };
        }
        const skip = cursor?.s ?? 0;
        const rows = Array.isArray(env.data) ? env.data.slice(skip) : undefined;
        const page = rows === undefined ? env : { ...env, data: rows, count: rows.length };
        const limit = clampBudget(view.uiBudgetBytes ?? UI_BUDGET_BYTES);
        // The answer adds endpoint_id and the kit cursor beside the envelope,
        // so room for both (with the cursor's largest offset) is kept back.
        const reserve = Buffer.byteLength(
          JSON.stringify({
            endpoint_id: op.id,
            nextCursor: encodeViewCursor({
              e: op.id,
              a: flat,
              s: Number.MAX_SAFE_INTEGER,
              ...(body === undefined ? {} : { b: body }),
            }),
          }),
          "utf8",
        );
        const fitted = applyBudget(page, Math.max(256, limit - reserve)) as typeof env;
        const kept = Array.isArray(fitted.data) ? fitted.data.length : undefined;
        const cut = rows !== undefined && kept !== undefined && kept < rows.length;
        const data: Record<string, unknown> = {
          endpoint_id: op.id,
          data: fitted.data,
          truncated: cut,
        };
        if (kept !== undefined) data.count = kept;
        if (env.total !== undefined) data.total = env.total;
        if (cut) {
          data.nextCursor = encodeViewCursor({
            e: op.id,
            a: flat,
            s: skip + (kept ?? 0),
            ...(body === undefined ? {} : { b: body }),
          });
        }
        if (env.nextCursor !== undefined) {
          data.upstreamNextCursor = env.nextCursor;
          const where = upstreamCursorOf(op, hooks);
          if (where) {
            data.upstreamCursorParam = where.param;
            data.upstreamCursorIn = where.in;
          }
        }
        if (fitted.hint !== undefined) data.hint = fitted.hint;
        const summary =
          kept === undefined
            ? `Read one ${op.id} record.`
            : `${kept} row${kept === 1 ? "" : "s"} from ${op.id}${cut ? "; more with nextCursor" : ""}.`;
        return { summary, data };
      },
    });
  }

  if (views.some((v) => (v.writeEndpoints ?? []).length > 0)) {
    tools.push({
      name: `${p}_view_write`,
      title: "View write (app only)",
      write: true,
      description:
        `[WRITE] App-only. Runs one ${profile.vendorLabel} catalog write that the calling view ` +
        "declared, as the signed-in person. Audited before it runs; DELETE requires " +
        "confirm=true. A host may hold it until the person confirms.",
      inputSchema: {
        view: z.string().min(1).max(200).describe("The calling view's model tool name."),
        endpoint_id: z.string().describe("A write endpoint the view declared."),
        ...profile.contextSchema,
        args: argsField,
        body: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("JSON body for POST/PATCH/PUT."),
        confirm: z.boolean().default(false).describe("Required true for DELETE."),
      },
      outputSchema: VIEW_WRITE_OUTPUT_SCHEMA,
      // The host names the calling view; see the header.
      meta: CALLING_VIEW_META,
      run: async (raw, ctx) => {
        const args = raw as Record<string, unknown> & { endpoint_id: string; confirm?: boolean };
        const view = viewOf(args.view);
        const op = declared(view, args.endpoint_id, "writeEndpoints");
        if (!op.writes) throw new McpKitError(`${op.id} is a read; use ${p}_view_fetch.`);
        if (op.method === "DELETE" && args.confirm !== true) {
          throw new McpKitError(
            "DELETE requires confirm=true.",
            `Re-call ${p}_view_write with confirm=true once the person has confirmed.`,
          );
        }
        await auditCatalogWrite(ctx, profile, options.auditActor, {
          tool: `${p}_view_write`,
          op,
          args,
          extra: { view: view.name, origin: "app" },
        });
        const result = await executeById(
          profile.index,
          op.id,
          { ...contextValues(args), args: args.args },
          executeHooksFor(profile, ctx),
          args.body,
        );
        const data = isEnvelope(result) ? result.data : result;
        return {
          summary: `${op.method} ${op.id} done.`,
          data: { endpoint_id: op.id, data: data ?? null },
        };
      },
    });
  }
  return tools;
}
