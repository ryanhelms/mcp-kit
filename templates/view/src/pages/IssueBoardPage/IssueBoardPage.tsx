/* The issue board: the composition root that connects the host to the
 * reusable components.
 *
 * - While the host holds the tool's result (its input has come, its result
 *   has not), the board draws a static table skeleton. Nothing animates:
 *   the kit's design rules ban looping animation.
 * - The model tool's result is the first page: no extra round trip. The rest
 *   is read through <prefix>_view_fetch, one page per call, which reads only
 *   the endpoints this view declared, as the person, within the UI budget.
 *   Rows append as pages land, with skeleton rows for the next page and,
 *   below them, a status line and bar that count real rows ("Read 10 of 18").
 * - A page that fails shows why and offers Try again; the rows read stay.
 * - Selecting a row tells the model what the person is looking at
 *   (ui/update-model-context) without posting a message.
 * - "Ask" puts one question about the row into the chat (ui/message).
 * - "Open" asks the host to open the vendor's own page; the host decides.
 */
import { useState } from "react";
import { Button, NoticeBar, StatePill } from "../../components/atoms";
import { failureText, viewState } from "@ryanhelms/mcp-kit/view";
import {
  ViewProgress,
  ViewSkeleton,
  useConnectedView,
  useProgressivePages,
  useToolResult,
} from "@ryanhelms/mcp-kit/view/react";
import { ViewStatus } from "../../components/molecules";
import { RecordTable, type RecordColumn } from "../../components/organisms";
import { ViewFrame } from "../../components/templates";
import type { Issue, IssueBoardData } from "../../contract";

const STATUS: Record<Issue["status"], { tone: "warn" | "neutral" | "ok"; label: string }> = {
  open: { tone: "warn", label: "Open" },
  in_review: { tone: "neutral", label: "In review" },
  closed: { tone: "ok", label: "Closed" },
};

const COLUMNS: RecordColumn<Issue>[] = [
  { key: "title", label: "Issue" },
  {
    key: "status",
    label: "Status",
    render: (row) => (
      <StatePill tone={STATUS[row.status].tone}>{STATUS[row.status].label}</StatePill>
    ),
  },
  { key: "assignee", label: "Assignee", render: (row) => row.assignee ?? "Unassigned" },
];

export function IssueBoardPage() {
  const view = useConnectedView();
  const result = useToolResult();
  const data = result.data as IssueBoardData | undefined;
  const [selected, setSelected] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();

  // The first page is the result's; the vendor's offset reaches the next.
  const read = useProgressivePages<Issue>({
    request: {
      endpoint_id: "issues.list",
      args: { project_id: data?.project.id ?? "", offset: "0" },
    },
    firstPage: (r) => {
      const d = r.data as IssueBoardData;
      return {
        rows: d.rows,
        total: d.total,
        cursor: r.nextCursor,
        upstreamNextCursor: d.nextOffset,
      };
    },
    nextArgs: (offset, args) => ({ ...args, offset }),
  });

  const state = viewState(result);
  const title = data ? `Issues on ${data.project.name}` : "Issues";

  const ask = async (row: Issue) => {
    const outcome = await view.askAbout(row, { question: `What is holding up "${row.title}"?` });
    setNotice(outcome.ok ? "Asked in the chat." : outcome.error);
  };
  const open = async (row: Issue) => {
    if (!row.url) return;
    const outcome = await view.openRecord(row.url);
    if (!outcome.ok) setNotice(outcome.error);
  };
  const select = (row: Issue) => {
    setSelected(row.id);
    void view.selectForModel(row, {
      summary: `The person selected issue ${row.id}: ${row.title}.`,
    });
  };

  const progress =
    read.status === "reading" ? (
      <ViewProgress done={read.done} total={read.total} label="Reading issues" />
    ) : null;
  // The read stops after maxPages (50) rather than read without end: say so.
  const stopped = read.stopped
    ? read.total !== undefined
      ? `Showing ${read.done} of ${read.total} issues.`
      : `Showing the first ${read.done} issues.`
    : null;
  const pageFailed =
    read.status === "failed" && state === "ready" ? (
      <ViewStatus
        state="failed"
        emptyTitle="No issues on this project"
        failureTitle="Some issues could not be read"
        failure={`Read ${read.done} issues, then a page failed: ${read.error ?? "no reason given"}`}
        onRetry={() => void read.retry()}
      />
    ) : null;

  return (
    <ViewFrame
      title={title}
      description={state === "ready" ? result.summary : undefined}
      busy={state === "loading" || read.status === "reading"}
      notice={notice ? <NoticeBar text={notice} onDismiss={() => setNotice(undefined)} /> : null}
      // Below the rows, so the rows already read never move when it goes.
      footer={progress ?? stopped}
    >
      {state === "ready" ? (
        <>
          <RecordTable
            caption={title}
            columns={COLUMNS}
            rows={read.rows}
            rowKey={(row) => row.id}
            rowLabel={(row) => row.title}
            selectedKey={selected}
            onSelect={select}
            rowActions={(row) => (
              <>
                <Button variant="ghost" size="sm" onClick={() => void ask(row)}>
                  Ask
                </Button>
                {row.url ? (
                  <Button variant="ghost" size="sm" onClick={() => void open(row)}>
                    Open
                  </Button>
                ) : null}
              </>
            )}
          />
          {read.pendingRows > 0 ? (
            <ViewSkeleton
              shape="table"
              rows={read.pendingRows}
              columns={COLUMNS.length + 1}
              header={false}
              label="Loading more issues"
            />
          ) : null}
          {pageFailed}
        </>
      ) : (
        <ViewStatus
          state={state}
          shape="table"
          columns={COLUMNS.length + 1}
          loadingLabel="Loading issues"
          emptyTitle="No issues on this project"
          emptyBody="Nothing is open, in review or closed here yet."
          failure={failureText(result)}
        />
      )}
    </ViewFrame>
  );
}
