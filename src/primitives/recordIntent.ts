import { slugCluster } from "../learning/intent.js";
import { appendIntent, maybePromoteHint, readIntents } from "../learning/log.js";
import type { IntentRecord, PromoteHint } from "../learning/types.js";
import type { CatalogIndex } from "../catalog/types.js";
import type { KitToolContext } from "./types.js";

export function recordAndHint(
  ctx: KitToolContext,
  index: CatalogIndex,
  opts: { goal?: string; cluster_id?: string | undefined; endpointId: string; argKeys: string[] },
): PromoteHint | undefined {
  const learning = ctx.config.learning;
  // In bearer mode the intent log would be process-wide state shared by
  // every caller — record nothing, hint nothing.
  if (!learning.enabled) return undefined;
  const op = index.byId.get(opts.endpointId);
  const record: IntentRecord = {
    ts: new Date().toISOString(),
    goal: opts.goal ?? "",
    cluster_id: opts.cluster_id || slugCluster(opts.endpointId),
    endpointId: opts.endpointId,
    argKeys: [...opts.argKeys].sort(),
    writes: op?.writes ?? false,
  };
  const path = learning.intentLogPath;
  const prior = readIntents(path);
  appendIntent(path, record);
  return maybePromoteHint([...prior, record], record, learning.promoteAfter, {
    prefix: learning.prefix,
  });
}

export function withHint<T extends Record<string, unknown>>(
  result: T,
  hint: PromoteHint | undefined,
): T & { promote_hint?: PromoteHint } {
  if (!hint) return result;
  return { ...result, promote_hint: hint };
}
