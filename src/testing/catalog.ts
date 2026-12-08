import type { CatalogOp } from "../catalog/types.js";

/*
 * A catalog write-flag guard for a server's own tests.
 *
 * The read tools (`<prefix>_call`, `_solve`, `_view_fetch`)
 * refuse only an op flagged `writes: true`, so a read may be a POST (Notion's
 * search, Jira's JQL search). That makes the flag the only thing between an
 * unflagged write and a call made while writes are off.
 *
 * The builder cannot refuse a non-GET read, because POST reads are real. So
 * the kit ships the check as a test helper: every non-GET op must be flagged
 * a write, unless the server names it in `readsWithBody`. A name there that is
 * no longer a non-GET read is reported too, so the list cannot go stale.
 */

export interface WriteFlagOptions {
  /** Ids of the non-GET ops that really are reads (a POST search). */
  readsWithBody?: readonly string[];
}

/** Every problem found, one line each; empty when the catalog is clean. */
export function unflaggedWrites(ops: Iterable<CatalogOp>, opts: WriteFlagOptions = {}): string[] {
  const reads = new Set(opts.readsWithBody ?? []);
  const seenReads = new Set<string>();
  const problems: string[] = [];
  for (const op of ops) {
    if (op.method === "GET" || op.writes === true) continue;
    if (reads.has(op.id)) {
      seenReads.add(op.id);
      continue;
    }
    problems.push(`${op.id} (${op.method}) is not flagged writes: true`);
  }
  for (const id of reads) {
    if (!seenReads.has(id)) {
      problems.push(`readsWithBody names "${id}", which is not a non-GET read in this catalog`);
    }
  }
  return problems;
}

/**
 * Throws, listing every problem, unless each non-GET op is a flagged write or
 * a declared read. Refuses an empty catalog, so a loader that returned
 * nothing cannot pass. Framework-neutral: call it inside any test.
 */
export function assertWritesFlagged(ops: Iterable<CatalogOp>, opts: WriteFlagOptions = {}): void {
  const all = [...ops];
  if (all.length === 0) {
    throw new Error("assertWritesFlagged: the catalog has no endpoints, so nothing was checked.");
  }
  const problems = unflaggedWrites(all, opts);
  if (problems.length > 0) {
    throw new Error(
      `assertWritesFlagged: ${problems.length} problem(s):\n${problems.map((p) => `- ${p}`).join("\n")}`,
    );
  }
}
