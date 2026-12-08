import type { CatalogIndex, CatalogOp, HttpMethod } from "./types.js";

/**
 * Keyword retriever — RECALL ONLY — recall only. Feeds
 * the list-endpoints tool results and the sampling candidate set. Never picks an
 * endpoint to auto-execute.
 */

const GOAL_STOP = new Set([
  "a",
  "an",
  "the",
  "of",
  "for",
  "to",
  "in",
  "on",
  "and",
  "or",
  "all",
  "get",
  "list",
  "show",
  "give",
  "me",
  "please",
]);

const SEARCH_STOP = new Set(["a", "an", "the", "of", "for", "to", "in", "on", "and", "or", "me"]);

export function tokenize(text: string, forGoal = false): string[] {
  const stop = forGoal ? GOAL_STOP : SEARCH_STOP;
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 1 && !stop.has(t));
}

function haystack(op: CatalogOp): string {
  return `${op.id} ${op.title} ${op.description} ${op.path} ${op.group}`.toLowerCase();
}

export interface SearchFilters {
  query?: string | undefined;
  group?: string | undefined;
  method?: HttpMethod | undefined;
  writes?: boolean | undefined;
  limit?: number | undefined;
}

export interface RankedOp {
  op: CatalogOp;
  score: number;
}

export function searchCatalog(index: CatalogIndex, filters: SearchFilters): RankedOp[] {
  const { all } = index;
  const qTokens = filters.query ? tokenize(filters.query) : [];
  const scored: RankedOp[] = [];
  for (const op of all) {
    if (filters.group && op.group !== filters.group) continue;
    if (filters.method && op.method !== filters.method) continue;
    if (filters.writes !== undefined && op.writes !== filters.writes) continue;
    let score = 1;
    if (qTokens.length > 0) {
      const hay = haystack(op);
      score = 0;
      for (const t of qTokens) {
        if (op.id === t || op.id.startsWith(`${t}.`)) score += 5;
        else if (op.id.includes(t)) score += 3;
        else if (hay.includes(t)) score += 1;
      }
      if (qTokens.includes("list") && op.id.endsWith(".list")) score += 4;
      if (qTokens.includes("get") && op.id.endsWith(".get")) score += 4;
      if (score === 0) continue;
    }
    scored.push({ op, score });
  }
  scored.sort((a, b) => b.score - a.score || a.op.id.localeCompare(b.op.id));
  const limit = filters.limit ?? (qTokens.length ? 20 : 100);
  return scored.slice(0, limit);
}
