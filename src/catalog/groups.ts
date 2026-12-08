import type { CursorHints } from "../compaction/generic.js";
import { McpKitError } from "../util/errors.js";
import { buildCatalogIndex } from "./engine.js";
import type { Paginator } from "./paginate.js";
import type { CatalogIndex, CatalogOp } from "./types.js";

/*
 * Catalog groups: one server, several products. Each group keeps
 * its own ops exactly as written (paths relative to the product's base), and
 * adds what differs per product: the base path (which may name the site, as
 * `/ex/jira/{cloudId}` does), the default paginator and the shaper. The
 * groups are indexed as one closed world, so an op id must be unique across
 * all of them.
 *
 * Not to be confused with `CatalogOp.group`, the resource group an op is
 * listed under in `<prefix>_list_endpoints` ("jira.issues"); a catalog group
 * is the product ("jira") that holds many of those.
 */

export interface CatalogGroup {
  /** The product's name, e.g. "jira". Unique across the groups. */
  name: string;
  /**
   * Prefixed to every op path of the group, e.g. `/ex/jira/{cloudId}`. Its
   * `{placeholders}` are filled like path parameters, from the args (and so
   * from the site context, when its pathParam is named here).
   */
  basePath?: string;
  ops: readonly CatalogOp[];
  /**
   * The group's paginator: one for every list, or per op. Return undefined
   * for an op that does not page. An op with no paginator keeps its 0.9
   * behaviour (the shaper alone decides nextCursor).
   */
  paginator?: Paginator | ((op: CatalogOp) => Paginator | undefined);
  /** The group's shaper, in place of the execute hooks' own for its ops. */
  shapePayload?: (payload: unknown, hints: CursorHints, op: CatalogOp) => unknown;
}

export interface GroupedCatalogIndex extends CatalogIndex {
  groups: readonly CatalogGroup[];
}

// Which group an op belongs to. Keyed by the op object buildGroupedCatalog
// made, which is a copy: the caller's own op objects are never registered, so
// a catalog array shared by two indexes cannot be claimed twice.
const GROUP_OF = new WeakMap<CatalogOp, CatalogGroup>();

// The caller's own op objects that some grouped catalog copied, by group
// name. Running one of these directly would skip the base path, so executeOp
// refuses it (see groupedOriginalOf).
const ORIGINALS = new WeakMap<CatalogOp, string>();

/** The group name when `op` is an original object a grouped catalog copied. */
export function groupedOriginalOf(op: CatalogOp): string | undefined {
  return GROUP_OF.has(op) ? undefined : ORIGINALS.get(op);
}

/** The group a grouped catalog put this op in, or undefined for an ungrouped op. */
export function catalogGroupOf(op: CatalogOp): CatalogGroup | undefined {
  return GROUP_OF.get(op);
}

/** The paginator for an op from its group, if the group declares one. */
export function groupPaginatorFor(op: CatalogOp): Paginator | undefined {
  const p = GROUP_OF.get(op)?.paginator;
  return typeof p === "function" ? p(op) : p;
}

/** Indexes several groups as one catalog. Refuses an op id two groups share. */
export function buildGroupedCatalog(groups: readonly CatalogGroup[]): GroupedCatalogIndex {
  const names = new Set<string>();
  const owner = new Map<string, string>();
  const all: CatalogOp[] = [];
  for (const group of groups) {
    if (!group.name || names.has(group.name)) {
      throw new McpKitError(`Duplicate or empty catalog group name "${group.name}".`);
    }
    names.add(group.name);
    if (group.ops.length === 0) {
      throw new McpKitError(`Catalog group "${group.name}" has no ops.`);
    }
    for (const op of group.ops) {
      const seen = owner.get(op.id);
      if (seen !== undefined) {
        throw new McpKitError(
          `Duplicate catalog id ${op.id}: in both "${seen}" and "${group.name}".`,
          "Op ids are one closed world across every group; prefix them with the product.",
        );
      }
      owner.set(op.id, group.name);
      const copy: CatalogOp = { ...op };
      GROUP_OF.set(copy, group);
      ORIGINALS.set(op, group.name);
      all.push(copy);
    }
  }
  return { ...buildCatalogIndex(all), groups: [...groups] };
}
