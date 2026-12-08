import { appendFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { slugCluster, trimUnderscores } from "./intent.js";
import type { IntentRecord, PromoteHint, PromoteParam, PromoteSkeleton } from "./types.js";

export function appendIntent(path: string, record: IntentRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(record) + "\n", { mode: 0o600 });
}

export function readIntents(path: string): IntentRecord[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean);
  const out: IntentRecord[] = [];
  for (const line of lines) {
    try {
      out.push(JSON.parse(line) as IntentRecord);
    } catch {
      // skip corrupt lines
    }
  }
  return out;
}

/**
 * Same-intent traces: cluster_id AND endpoint match, else endpoint + identical
 * arg-key set for records that carry no cluster id (hand-written or older log
 * lines — recordAndHint always sets one).
 *
 * The endpoint has to match even on the cluster_id branch: the skeleton pins a
 * single endpoint_id, so one slug reused against two endpoints would otherwise
 * count as one cluster and compile a shortcut for whichever call happened to be
 * current.
 */
export function clusterHits(
  intents: IntentRecord[],
  current: Pick<IntentRecord, "cluster_id" | "endpointId" | "argKeys" | "writes">,
): IntentRecord[] {
  if (current.writes) return [];
  return intents.filter((row) => {
    if (row.writes) return false;
    if (current.cluster_id && row.cluster_id) {
      return row.cluster_id === current.cluster_id && row.endpointId === current.endpointId;
    }
    if (row.endpointId !== current.endpointId) return false;
    return (
      row.argKeys.length === current.argKeys.length &&
      row.argKeys.every((k) => current.argKeys.includes(k))
    );
  });
}

/**
 * Catalog arg names are camelCase (`sortBy`) or bracketed (`filter[status]`),
 * but a promoted param must be snake_case. Convert for the param side while the
 * arg_template keeps the real catalog key — otherwise the skeleton the server
 * hands out is rejected by the server's own validator.
 */
export function paramNameFor(catalogKey: string): string {
  const snake = trimUnderscores(
    catalogKey
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_"),
  ).slice(0, 40);
  return /^[a-z]/.test(snake) ? snake : `arg_${snake}`.slice(0, 40);
}

/** Tool naming woven into skeletons and hints. */
export interface LearningNaming {
  /** Tool-name prefix, e.g. "forma" → forma_<cluster>, forma_promote. */
  prefix: string;
}

function skeletonFrom(
  traces: IntentRecord[],
  current: IntentRecord,
  naming: LearningNaming,
): PromoteSkeleton {
  const keys = new Set<string>();
  for (const t of traces) for (const k of t.argKeys) keys.add(k);
  const chosen = [...keys].slice(0, 6);
  const dropped = [...keys].slice(6);

  const taken = new Set<string>();
  const params: PromoteParam[] = [];
  const arg_template: Record<string, string> = {};
  for (const catalogKey of chosen) {
    let name = paramNameFor(catalogKey);
    let n = 2;
    while (taken.has(name)) name = `${paramNameFor(catalogKey)}_${n++}`.slice(0, 40);
    taken.add(name);
    // Required only if every trace in the cluster supplied it; a filter used in
    // one call out of three should not become mandatory.
    const required = traces.every((t) => t.argKeys.includes(catalogKey));
    params.push({
      name,
      type: "string",
      required,
      describe: `${catalogKey} for this compiled tool.`,
    });
    arg_template[catalogKey] = `$${name}`;
  }
  const cluster = current.cluster_id || slugCluster(current.endpointId);
  const droppedNote =
    dropped.length > 0
      ? ` Dropped ${dropped.length} arg(s) beyond the 6-param limit (${dropped.join(", ")}) — add them as fixed values in arg_template if they matter.`
      : "";
  return {
    name: `${naming.prefix}_${cluster}`,
    title: cluster.replaceAll("_", " "),
    description:
      `Compiled shortcut for ${cluster}. Prefer this over ${naming.prefix}_solve for this intent.` +
      droppedNote,
    endpoint_id: current.endpointId,
    cluster_id: cluster,
    params,
    arg_template,
  };
}

export function maybePromoteHint(
  intents: IntentRecord[],
  current: IntentRecord,
  threshold: number,
  naming: LearningNaming,
): PromoteHint | undefined {
  if (current.writes) return undefined;
  const traces = clusterHits(intents, current);
  if (traces.length < threshold) return undefined;
  const skeleton = skeletonFrom(traces, current, naming);
  return {
    cluster_id: skeleton.cluster_id,
    hits: traces.length,
    // Goal text is STRIPPED: the intent log is process-wide under the
    // HTTP transport, so other callers' question text must never be echoed
    // back to this one. The traces stay as a reminder of the cluster's shape.
    traces: traces.slice(-5).map((t) => ({ ...t, goal: "" })),
    skeleton,
    hint:
      `This intent (cluster_id=${skeleton.cluster_id}) has been seen ${traces.length} times. ` +
      `The skeleton is ready to promote as-is; edit it if a value should be fixed rather ` +
      `than a parameter, or to give the tool a clearer name. Then call ${naming.prefix}_promote.`,
  };
}
