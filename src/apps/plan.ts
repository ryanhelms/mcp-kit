/* What a view definition becomes on the wire: the model tool's _meta and
 * annotations, each app tool's, and the resource's _meta.ui. One function, so
 * registration and the invariants read the same answer.
 */
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { VIEW_META_KEY, type ViewResourceMeta } from "./contract/index.js";
import { viewUri } from "./define.js";
import type { AnyAppTool, AnyView, ViewCsp, Visibility } from "./types.js";

export const DEFAULT_MODEL_VISIBILITY: readonly Visibility[] = ["model", "app"];
export const APP_ONLY: readonly Visibility[] = ["app"];

export interface UiResourceMeta {
  csp: Required<{ [K in keyof ViewCsp]: string[] }>;
  permissions?: Record<string, Record<string, never>>;
  prefersBorder: boolean;
  domain?: string;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function uiResourceMeta(def: AnyView): UiResourceMeta {
  const csp = def.csp ?? {};
  const out: UiResourceMeta = {
    csp: {
      connectDomains: [...(csp.connectDomains ?? [])],
      resourceDomains: [...(csp.resourceDomains ?? [])],
      frameDomains: [...(csp.frameDomains ?? [])],
      baseUriDomains: [...(csp.baseUriDomains ?? [])],
    },
    prefersBorder: def.prefersBorder ?? true,
  };
  if (def.permissions !== undefined) out.permissions = { ...def.permissions };
  if (def.domain !== undefined) out.domain = def.domain;
  return out;
}

export interface ToolPlan {
  name: string;
  role: "model" | "app";
  title: string | undefined;
  description: string;
  write: boolean;
  annotations: ToolAnnotations;
  meta: Record<string, unknown>;
  /** The visibility the tool lists. */
  visibility: readonly Visibility[];
}

/** The model tool: `_meta.ui.resourceUri` is always the kit's; the rest may be overridden. */
export function modelToolPlan(def: AnyView, prefix: string, viewMeta?: ViewResourceMeta): ToolPlan {
  const raw = record(def.meta);
  const rawUi = record(raw.ui);
  const visibility =
    (rawUi.visibility as Visibility[] | undefined) ?? def.visibility ?? DEFAULT_MODEL_VISIBILITY;
  const meta: Record<string, unknown> = {
    ...raw,
    ui: { ...rawUi, resourceUri: viewUri(def.name, prefix, def.major ?? 1), visibility },
  };
  if (viewMeta !== undefined) meta[VIEW_META_KEY] = viewMeta;
  const annotations: ToolAnnotations = { readOnlyHint: true, ...def.annotations };
  return {
    name: def.name,
    role: "model",
    title: def.title,
    description: def.description,
    write: annotations.readOnlyHint === false,
    annotations,
    meta,
    visibility,
  };
}

/** An app tool: `["app"]` unless the raw _meta overrides it (which the invariants refuse). */
export function appToolPlan(tool: AnyAppTool): ToolPlan {
  const raw = record(tool.meta);
  const rawUi = record(raw.ui);
  const visibility = (rawUi.visibility as Visibility[] | undefined) ?? APP_ONLY;
  const write = tool.write === true;
  return {
    name: tool.name,
    role: "app",
    title: tool.title,
    description: tool.description,
    write,
    annotations: { readOnlyHint: !write, ...tool.annotations },
    meta: { ...raw, ui: { ...rawUi, visibility: [...visibility] } },
    visibility,
  };
}
