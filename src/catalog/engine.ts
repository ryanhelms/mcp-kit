import type { CatalogIndex, CatalogOp } from "./types.js";

/**
 * Index a vendor's operations. The vendor memoizes the result itself — the kit
 * keeps no module-level cache, so two servers (or two tests) never share one.
 */
export function buildCatalogIndex(all: CatalogOp[]): CatalogIndex {
  const byId = new Map<string, CatalogOp>();
  const byGroup = new Map<string, CatalogOp[]>();
  for (const op of all) {
    if (byId.has(op.id)) throw new Error(`Duplicate catalog id: ${op.id}`);
    byId.set(op.id, op);
    const list = byGroup.get(op.group) ?? [];
    list.push(op);
    byGroup.set(op.group, list);
  }
  return { all, byId, byGroup };
}

export function groups(index: CatalogIndex): string[] {
  return [...index.byGroup.keys()].sort();
}

export interface CatalogGroupSketch {
  group: string;
  count: number;
  examples: string[];
}

/** Cheap menu for the model — no English ranking. */
export function catalogSketch(index: CatalogIndex): CatalogGroupSketch[] {
  return groups(index).map((group) => {
    const ops = index.byGroup.get(group) ?? [];
    const lists = ops.filter((o) => o.id.endsWith(".list")).map((o) => o.id);
    // Not every group has a `.list` row. Fall back to any read so the sketch
    // never shows a group with no way in.
    const examples = lists.length > 0 ? lists : ops.filter((o) => !o.writes).map((o) => o.id);
    return { group, count: ops.length, examples: examples.slice(0, 3) };
  });
}
