import type { ViewDefinition } from "./types.js";

/**
 * Declares a view. The definition is frozen, so a server builds it once (at
 * module load) and every registration reads the same object; the kit reads
 * its HTML once per definition.
 */
export function defineView<Ctx = unknown, A = Record<string, unknown>, D = unknown>(
  def: ViewDefinition<Ctx, A, D>,
): ViewDefinition<Ctx, A, D> {
  return Object.freeze({ ...def });
}

/** The view part of a model tool name: `acme_issue_board` with prefix `acme` is `issue_board`. */
export function viewSlug(name: string, prefix: string): string {
  return name.startsWith(`${prefix}_`) ? name.slice(prefix.length + 1) : name;
}

/** `ui://<prefix>/<view>/v<major>` (versioned, so a host may cache it by URI). */
export function viewUri(name: string, prefix: string, major = 1): string {
  return `ui://${prefix}/${viewSlug(name, prefix)}/v${major}`;
}
