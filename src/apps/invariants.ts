/* The view invariants.
 *
 * One implementation of every rule in VIEW_INVARIANT_RULES. prepareViews and
 * createToolTable run it once at startup and refuse to start on a violation,
 * as checkToolInvariants does for vendor tools. The marketplace's lint_app
 * imports the same function, over a server's view definitions or over what a
 * running server lists, so a plugin check and a server's startup can never
 * disagree about what a valid view is.
 */
import {
  MCP_APP_MIME_TYPE,
  type ViewInvariantResult,
  type ViewInvariantRule,
  type ViewInvariantViolation,
} from "./contract/index.js";
import { isExplicitHost } from "./csp.js";
import { viewUri } from "./define.js";
import { isHtmlDocument, loadHtml } from "./html.js";
import { describeAnimation, findAnimation } from "./motion.js";
import { appToolPlan, modelToolPlan, uiResourceMeta } from "./plan.js";
import { normaliseOutput, validateJson, type JsonSchemaObject } from "./schema.js";
import type { AnyAppTool, AnyView, CatalogLike, ViewManifest, Visibility } from "./types.js";

export interface ViewInvariantOptions {
  /** The server's tool-name prefix: `acme` for `acme_issue_board`. */
  prefix: string;
  /**
   * For a live listing: whether the server was started with writes on. When
   * false, any write tool in the listing breaks `write-gate`. Not used for
   * definitions, whose write tools registration itself leaves out.
   */
  writesEnabled?: boolean | undefined;
  /** The catalog, for the `endpoints` rule. A server without one may declare none. */
  catalog?: CatalogLike | undefined;
  /** Names already taken by the server's other tools, for `unique-name`. */
  reservedNames?: readonly string[] | undefined;
  /** Definitions only: app tools no single view owns, checked like a view's own. */
  appTools?: readonly AnyAppTool[] | undefined;
}

/** Thrown at startup when a view set breaks an invariant; lists every violation. */
export class ViewInvariantError extends Error {
  readonly violations: ViewInvariantViolation[];
  constructor(violations: ViewInvariantViolation[]) {
    super(
      "MCP App views break the kit's invariants:\n" +
        violations.map((v) => `  [${v.rule}] ${v.subject}: ${v.message}`).join("\n"),
    );
    this.name = "ViewInvariantError";
    this.violations = violations;
  }
}

interface ToolEntry {
  name: string;
  role: "model" | "app";
  description: string;
  readOnly: boolean;
  /** As listed; undefined when the tool leaves the spec default. */
  visibility: readonly Visibility[] | undefined;
  resourceUri: string | undefined;
  outputSchema: JsonSchemaObject | undefined;
}

interface ResourceEntry {
  uri: string;
  mimeType: string | undefined;
  text: string | undefined;
  csp: Record<string, unknown> | undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const SPEC_DEFAULT: readonly Visibility[] = ["model", "app"];

function fromManifest(manifest: ViewManifest): { tools: ToolEntry[]; resources: ResourceEntry[] } {
  const tools: ToolEntry[] = [];
  for (const tool of manifest.tools) {
    const ui = record(tool._meta?.ui);
    if (ui === undefined) continue; // not part of any view
    const visibility = Array.isArray(ui.visibility) ? (ui.visibility as Visibility[]) : undefined;
    const resourceUri = typeof ui.resourceUri === "string" ? ui.resourceUri : undefined;
    const visibleToModel = (visibility ?? SPEC_DEFAULT).includes("model");
    tools.push({
      name: tool.name,
      role: resourceUri !== undefined && visibleToModel ? "model" : "app",
      description: tool.description ?? "",
      readOnly: tool.annotations?.readOnlyHint === true,
      visibility,
      resourceUri,
      outputSchema: tool.outputSchema,
    });
  }
  const resources: ResourceEntry[] = manifest.resources
    .filter((r) => r.uri.startsWith("ui://") || r.mimeType === MCP_APP_MIME_TYPE)
    .map((r) => ({
      uri: r.uri,
      mimeType: r.mimeType,
      text:
        r.text ??
        (typeof r.blob === "string" ? Buffer.from(r.blob, "base64").toString("utf8") : undefined),
      csp: record(record(r._meta?.ui)?.csp),
    }));
  return { tools, resources };
}

function appEntry(tool: AnyAppTool): ToolEntry {
  const plan = appToolPlan(tool);
  return {
    name: plan.name,
    role: "app",
    description: plan.description,
    readOnly: !plan.write,
    visibility: plan.visibility,
    resourceUri: undefined,
    outputSchema: undefined,
  };
}

function fromDefinitions(
  views: readonly AnyView[],
  prefix: string,
  serverAppTools: readonly AnyAppTool[],
): { tools: ToolEntry[]; resources: ResourceEntry[] } {
  const tools: ToolEntry[] = [];
  const resources = new Map<string, ResourceEntry>();
  for (const def of views) {
    const model = modelToolPlan(def, prefix);
    tools.push({
      name: model.name,
      role: "model",
      description: model.description,
      readOnly: !model.write,
      visibility: model.visibility,
      resourceUri: viewUri(def.name, prefix, def.major ?? 1),
      outputSchema: normaliseOutput(def.outputSchema, `${def.name} outputSchema`).json,
    });
    for (const tool of def.appTools ?? []) tools.push(appEntry(tool));
    const uri = viewUri(def.name, prefix, def.major ?? 1);
    if (resources.has(uri)) continue;
    let text: string | undefined;
    try {
      text = loadHtml(def, def.html).text;
    } catch {
      text = undefined;
    }
    resources.set(uri, {
      uri,
      mimeType: MCP_APP_MIME_TYPE,
      text,
      csp: uiResourceMeta(def).csp,
    });
  }
  for (const tool of serverAppTools) tools.push(appEntry(tool));
  return { tools, resources: [...resources.values()] };
}

function endpointViolations(
  views: readonly AnyView[],
  catalog: CatalogLike | undefined,
  out: ViewInvariantViolation[],
): void {
  for (const def of views) {
    const reads = def.endpoints ?? [];
    const writes = def.writeEndpoints ?? [];
    if (reads.length + writes.length === 0) continue;
    const add = (message: string) => out.push({ rule: "endpoints", subject: def.name, message });
    if (catalog === undefined) {
      add(
        "declares catalog endpoints, but this server has no catalog. <prefix>_view_fetch is for " +
          "catalog servers; give the view explicit app tools instead.",
      );
      continue;
    }
    for (const id of reads) {
      const op = catalog.byId.get(id);
      if (op === undefined) add(`endpoint "${id}" is not in the catalog.`);
      // writes, not the method, decides it: a POST search is a read.
      else if (op.writes) {
        add(`endpoint "${id}" is a ${op.method} write, not a read; declare it in writeEndpoints.`);
      }
    }
    for (const id of writes) {
      const op = catalog.byId.get(id);
      if (op === undefined) add(`write endpoint "${id}" is not in the catalog.`);
      else if (!op.writes) add(`write endpoint "${id}" is a read; declare it in endpoints.`);
    }
  }
}

/**
 * Checks views against every static invariant. Pass the view definitions, or
 * a live server's listing (`tools/list` plus the `resources/read` contents of
 * its `ui://` resources). Returns every violation; never throws for one.
 */
export function checkViewInvariants(
  input: readonly AnyView[] | ViewManifest,
  options: ViewInvariantOptions,
): ViewInvariantResult {
  const definitions = Array.isArray(input);
  const { tools, resources } = definitions
    ? fromDefinitions(input as readonly AnyView[], options.prefix, options.appTools ?? [])
    : fromManifest(input as ViewManifest);
  const violations: ViewInvariantViolation[] = [];
  const add = (rule: ViewInvariantRule, subject: string, message: string) =>
    violations.push({ rule, subject, message });

  const seen = new Set(options.reservedNames ?? []);
  for (const t of tools) {
    if (!t.name.startsWith(`${options.prefix}_`)) {
      add("prefix", t.name, `tool name must start with ${options.prefix}_.`);
    }
    if (seen.has(t.name)) add("unique-name", t.name, "another tool on this server has this name.");
    seen.add(t.name);
    if (t.role === "model") {
      if (t.outputSchema === undefined || t.outputSchema.type !== "object") {
        add(
          "output-schema",
          t.name,
          "a view's model tool must declare an object outputSchema: it is the view's data contract.",
        );
      }
      if (!(t.visibility ?? SPEC_DEFAULT).includes("model")) {
        add(
          "model-visible",
          t.name,
          'a view\'s model tool must be visible to the model ("model").',
        );
      }
    }
    if (t.role === "app" && t.readOnly) {
      const v = t.visibility ?? SPEC_DEFAULT;
      if (!(v.length === 1 && v[0] === "app")) {
        add(
          "app-only-hidden",
          t.name,
          `an app tool must be hidden from the model: visibility ["app"], not ${JSON.stringify(v)}.`,
        );
      }
    }
    if (!t.readOnly) {
      if (!t.description.startsWith("[WRITE]")) {
        add("write-prefix", t.name, "a write tool's description must start with [WRITE].");
      } else if (t.visibility === undefined || !t.visibility.includes("app")) {
        add(
          "write-prefix",
          t.name,
          'a write tool an app may call must list "app" in its visibility explicitly.',
        );
      }
      if (!definitions && options.writesEnabled === false) {
        add("write-gate", t.name, "a write tool is listed while writes are disabled.");
      }
    }
  }

  const uris = new Set<string>();
  for (const t of tools) if (t.resourceUri !== undefined) uris.add(t.resourceUri);
  const seenResources = new Set<string>();
  for (const r of resources) {
    if (seenResources.has(r.uri)) add("unique-name", r.uri, "two resources share this URI.");
    seenResources.add(r.uri);
    uris.add(r.uri);
  }
  const versioned = new RegExp(`^ui://${escape(options.prefix)}/[a-z0-9][a-z0-9_-]*/v[1-9][0-9]*$`);
  for (const uri of uris) {
    if (!versioned.test(uri)) {
      add("versioned-uri", uri, `a view URI must be ui://${options.prefix}/<view>/v<major>.`);
    }
  }
  const served = new Set(resources.map((r) => r.uri));
  for (const t of tools) {
    if (t.resourceUri !== undefined && !served.has(t.resourceUri)) {
      add("html", t.resourceUri, `${t.name} points at a resource the server does not serve.`);
    }
  }

  for (const r of resources) {
    if (r.mimeType !== MCP_APP_MIME_TYPE) {
      add("html", r.uri, `the resource's MIME type must be ${MCP_APP_MIME_TYPE}.`);
    }
    if (!isHtmlDocument(r.text)) {
      add("html", r.uri, "the resource must be a non-empty HTML5 document (<!doctype html>).");
    }
    const moving = r.text === undefined ? [] : findAnimation(r.text);
    if (moving.length > 0) {
      add(
        "no-animation",
        r.uri,
        `the view's HTML carries CSS animation: ${describeAnimation(moving)}. The kit's design rules ` +
          "ban looping animation: draw a static skeleton (ViewSkeleton) and real progress " +
          "(ViewProgress) instead.",
      );
    }
    for (const [list, sources] of Object.entries(r.csp ?? {})) {
      if (!Array.isArray(sources)) continue;
      for (const source of sources) {
        if (typeof source !== "string" || !isExplicitHost(source)) {
          add(
            "csp-explicit-host",
            r.uri,
            `csp.${list} entry ${JSON.stringify(source)} is not an explicit https origin ` +
              "(no wildcards, keywords, schemes alone or paths; http only on loopback).",
          );
        }
      }
    }
  }

  if (definitions) endpointViolations(input as readonly AnyView[], options.catalog, violations);
  return { ok: violations.length === 0, violations };
}

/** The listed shape of a view's model tool, for {@link checkViewResult}. */
export interface ListedViewTool {
  name: string;
  outputSchema?: Record<string, unknown> | undefined;
}

/** The result shape {@link checkViewResult} reads. */
export interface CheckedResult {
  content?: Array<{ type: string; text?: unknown; [key: string]: unknown }> | undefined;
  structuredContent?: Record<string, unknown> | undefined;
  isError?: boolean | undefined;
}

/**
 * Checks one tool result against the per-call invariants: `summary` (a
 * non-empty text block, which the model and text-only hosts read) and
 * `data-schema` (structuredContent matches the listed outputSchema).
 */
export function checkViewResult(tool: ListedViewTool, result: CheckedResult): ViewInvariantResult {
  const violations: ViewInvariantViolation[] = [];
  const text = (result.content ?? [])
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => String(b.text))
    .join("")
    .trim();
  if (text === "") {
    violations.push({
      rule: "summary",
      subject: tool.name,
      message: "the result carries no text summary for the model.",
    });
  }
  if (result.isError !== true && tool.outputSchema !== undefined) {
    if (result.structuredContent === undefined) {
      violations.push({
        rule: "data-schema",
        subject: tool.name,
        message: "the tool declares an outputSchema but returned no structuredContent.",
      });
    } else {
      const check = validateJson(tool.outputSchema, result.structuredContent);
      if (!check.ok) {
        violations.push({
          rule: "data-schema",
          subject: tool.name,
          message: `structuredContent does not match the outputSchema: ${check.message}`,
        });
      }
    }
  }
  return { ok: violations.length === 0, violations };
}
