import type { CatalogIndex } from "../catalog/types.js";
import { McpKitError } from "../util/errors.js";
import { CLUSTER_ID } from "./intent.js";
import { planNamePattern, type LearningConfig } from "./store.js";
import type { CompiledPlan, PromoteParam } from "./types.js";

/**
 * Shape guard for arg_template keys. Vendor query params are camelCase
 * (`sortBy`) and JSON:API filters carry dots and hyphens
 * (`filter[attributes.displayName]-contains`), so the character class must
 * admit them — membership of the op's params is the real gate below.
 */
const PARAM = /^[a-zA-Z][a-zA-Z0-9_.[\]-]{0,60}$/;
/**
 * Opaque literal ids: long digit runs, GUID-looking strings, and the same 128
 * bits written as 32 hex digits without hyphens (Notion's id form).
 */
const BAKED_ID =
  /^(\d{3,}|(b\.)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32}))$/i;
const MAX_PARAMS = 6;

export interface PromoteInput {
  name: string;
  title?: string | undefined;
  description: string;
  endpoint_id: string;
  cluster_id: string;
  params: PromoteParam[];
  arg_template: Record<string, string>;
}

export interface ValidatePromoteOptions {
  learning: LearningConfig;
  index: CatalogIndex;
  /**
   * Names a compiled tool may never take — the vendor's registered primitives.
   * Registering over one throws inside the MCP SDK, and because the plan is
   * persisted, every subsequent start would rethrow, permanently bricking the
   * server. Include write tools even when writes are off, so the collision
   * cannot lie dormant and detonate when an operator opts in.
   */
  reservedToolNames: readonly string[];
  /** Context keys usable in arg_template beyond the op's declared params. */
  contextKeys: readonly string[];
  writesEnabled: boolean;
  /** Env var named in the writes-disabled refusal, e.g. FORMA_MCP_ENABLE_WRITES. */
  writesEnvVar: string;
}

export function validatePromote(input: PromoteInput, opts: ValidatePromoteOptions): CompiledPlan {
  const { learning, index } = opts;
  const prefix = learning.prefix;
  if (!planNamePattern(prefix).test(input.name)) {
    throw new McpKitError(
      `Invalid tool name "${input.name}".`,
      `Use ${prefix}_<snake_case>, starting with a letter, e.g. ${prefix}_list_open_issues.`,
    );
  }
  if (opts.reservedToolNames.includes(input.name)) {
    throw new McpKitError(
      `"${input.name}" is a built-in primitive and cannot be used for a compiled tool.`,
      `Pick a name describing the intent, e.g. ${prefix}_list_open_issues.`,
    );
  }
  if (!input.description?.trim()) {
    throw new McpKitError("description is required and must be non-empty.");
  }
  if (!Array.isArray(input.params) || input.params.length > MAX_PARAMS) {
    throw new McpKitError(
      `params must be an array of at most ${MAX_PARAMS} generic fields.`,
      `Keep using ${prefix}_call for highly parameterized one-offs.`,
    );
  }
  const seen = new Set<string>();
  for (const p of input.params) {
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(p.name)) {
      throw new McpKitError(`Invalid param name "${p.name}". Use snake_case letters.`);
    }
    if (seen.has(p.name)) throw new McpKitError(`Duplicate param "${p.name}".`);
    seen.add(p.name);
    if (p.type !== "string" && p.type !== "number" && p.type !== "boolean") {
      throw new McpKitError(`Param "${p.name}" type must be string, number, or boolean.`);
    }
    if (!p.describe?.trim()) {
      throw new McpKitError(`Param "${p.name}" needs a one-line describe for the model.`);
    }
  }
  if (!CLUSTER_ID.test(input.cluster_id)) {
    throw new McpKitError(
      `Invalid cluster_id "${input.cluster_id}".`,
      "Use a snake_case slug like list_open_issues.",
    );
  }
  const op = index.byId.get(input.endpoint_id);
  if (!op) {
    throw new McpKitError(
      `Unknown endpoint_id "${input.endpoint_id}".`,
      `Look it up with ${prefix}_list_endpoints.`,
    );
  }
  if (op.writes && !opts.writesEnabled) {
    throw new McpKitError(
      "Refusing to promote a write endpoint while writes are disabled.",
      `Set ${opts.writesEnvVar}=true to allow write compiled tools (writes are opt-in).`,
    );
  }
  if (typeof input.arg_template !== "object" || input.arg_template === null) {
    throw new McpKitError("arg_template must be an object of string values.");
  }
  const allowedKeys = new Set([...opts.contextKeys, ...op.params.map((p) => p.name)]);
  for (const [key, value] of Object.entries(input.arg_template)) {
    if (typeof value !== "string") {
      throw new McpKitError(`arg_template.${key} must be a string (use $param placeholders).`);
    }
    if (!PARAM.test(key) || !allowedKeys.has(key)) {
      throw new McpKitError(
        `arg_template.${key} is not a parameter of ${op.id}.`,
        `Allowed: ${[...allowedKeys].join(", ")}.`,
      );
    }
    if (BAKED_ID.test(value)) {
      throw new McpKitError(
        `arg_template.${key} looks like a baked-in id ("${value}").`,
        "Promote the id as a parameter instead of hard-coding it.",
      );
    }
    const refs = [...value.matchAll(/\$([a-z][a-z0-9_]*)/g)].map((m) => m[1]);
    for (const ref of refs) {
      if (ref && !seen.has(ref)) {
        throw new McpKitError(
          `arg_template.${key} references $${ref} which is not a promoted param.`,
        );
      }
    }
  }
  const now = new Date().toISOString();
  return {
    name: input.name,
    title: input.title?.trim() || input.name.slice(prefix.length + 1).replaceAll("_", " "),
    description: input.description.trim(),
    write: op.writes,
    endpointId: op.id,
    params: input.params.map((p) => ({
      name: p.name,
      type: p.type,
      required: p.required !== false,
      describe: p.describe.trim(),
    })),
    argTemplate: input.arg_template,
    cluster: input.cluster_id,
    hits: 0,
    createdAt: now,
    lastUsedAt: now,
  };
}
