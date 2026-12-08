import type { Envelope } from "./envelope.js";

/** The most dot-paths one call may name; a projection is a short list. */
export const MAX_FIELDS = 50;

/**
 * Keeps only the named paths of a value. Paths are pre-split into segments.
 * An array is projected element by element, so `assignees.name` on
 * `[{name, id}, …]` keeps `[{name}, …]`. A key that is absent, or a path that
 * runs into a scalar before it ends, is left out rather than written as null.
 */
function project(value: unknown, paths: string[][]): unknown {
  if (Array.isArray(value)) return value.map((item) => project(item, paths));
  if (typeof value !== "object" || value === null) return undefined;
  const byHead = new Map<string, string[][]>();
  for (const [head, ...rest] of paths) {
    if (head === undefined) continue;
    const group = byHead.get(head) ?? [];
    group.push(rest);
    byHead.set(head, group);
  }
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [head, rests] of byHead) {
    if (!Object.prototype.hasOwnProperty.call(source, head)) continue;
    const child = source[head];
    // `a` and `a.b` together: the whole of `a` was asked for.
    if (rests.some((rest) => rest.length === 0)) {
      out[head] = child;
      continue;
    }
    const picked = project(child, rests);
    if (picked !== undefined) out[head] = picked;
  }
  return out;
}

function splitPaths(fields: readonly string[]): string[][] {
  return fields.map((f) => f.split(".").filter((s) => s !== "")).filter((s) => s.length > 0);
}

/**
 * Keeps only the named dot-paths of one shaped row.
 * Paths name keys as the shaped row has them — JSON:API attributes are already
 * merged up and single relationships collapsed to `<name>Id` — so a typed
 * caller asks for exactly what it reads.
 */
export function projectRow(row: unknown, fields: readonly string[]): unknown {
  if (typeof row !== "object" || row === null || Array.isArray(row)) return row;
  return project(row, splitPaths(fields));
}

/** Projects every row of a list envelope, or the record of a detail one. */
export function projectEnvelope<E extends Envelope>(env: E, fields: readonly string[]): E {
  if (fields.length === 0) return env;
  const data = Array.isArray(env.data)
    ? env.data.map((row) => projectRow(row, fields))
    : projectRow(env.data, fields);
  return { ...env, data };
}
