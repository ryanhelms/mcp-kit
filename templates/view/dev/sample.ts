/* Sample data for the dev host page and the page test: what the server's
 * model tool and view_fetch would answer. Not shipped: dev/ is not built. */
import { CALLING_VIEW_ARG_META_KEY } from "@ryanhelms/mcp-kit/apps/contract";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Issue, IssueBoardData } from "../src/contract";

const TITLES = [
  "Leak at level 3 riser",
  "Crack in east stair landing",
  "Fire door does not close",
  "Missing handrail bracket",
  "Damp patch in plant room",
  "Cable tray not earthed",
  "Ceiling tile stained",
  "Loose floor box cover",
  "Lift lobby light out",
  "Sealant gap at window 12",
];
const NAMES = ["Ana Ruiz", "Ben Okafor", undefined, "Chen Wei"];
const STATUSES: Issue["status"][] = ["open", "in_review", "open", "closed"];

export function issue(i: number): Issue {
  const assignee = NAMES[i % NAMES.length];
  return {
    id: String(1000 + i),
    title: TITLES[i % TITLES.length] ?? `Issue ${i}`,
    status: STATUSES[i % STATUSES.length] ?? "open",
    ...(assignee ? { assignee } : {}),
    url: `https://vendor.example/projects/p1/issues/${1000 + i}`,
  };
}

export const FIRST_PAGE: IssueBoardData = {
  project: { id: "p1", name: "Riverside Tower" },
  rows: Array.from({ length: 6 }, (_, i) => issue(i)),
  total: 18,
  nextOffset: "6",
};

export function boardResult(data: IssueBoardData = FIRST_PAGE): CallToolResult {
  return {
    content: [{ type: "text", text: `${data.rows.length} issues on ${data.project.name}.` }],
    structuredContent: data as unknown as Record<string, unknown>,
  };
}

/** What acme_view_fetch answers for issues.list: 4 rows a page, 3 pages after the first. */
export async function viewFetch(args: Record<string, unknown>): Promise<CallToolResult> {
  const offset = Number((args.args as { offset?: unknown } | undefined)?.offset ?? 0);
  const rows = Array.from({ length: 4 }, (_, i) => issue(offset + i));
  const next = offset + 4 < 18 ? String(offset + 4) : undefined;
  return {
    content: [{ type: "text", text: `${rows.length} issues.` }],
    structuredContent: {
      endpoint_id: "issues.list",
      data: rows,
      truncated: false,
      total: 18,
      ...(next ? { upstreamNextCursor: next } : {}),
    },
  };
}

export const TOOLS = [
  {
    name: "acme_issue_board",
    inputSchema: { type: "object" as const },
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: "ui://acme/issue_board/v1", visibility: ["model", "app"] } },
  },
  {
    name: "acme_view_fetch",
    inputSchema: { type: "object" as const },
    annotations: { readOnlyHint: true },
    // As the kit lists it: the host writes the calling view into `view`.
    _meta: { ui: { visibility: ["app"] }, [CALLING_VIEW_ARG_META_KEY]: "view" },
  },
];
