/* The three states a view draws when it has no rows to show: loading, empty
 * and failed. They are three different things, never one spinner.
 *
 * - loading: a static skeleton in the shape of the content, in a region a
 *   screen reader hears as "Loading" rather than as empty boxes. It is the
 *   kit's ViewSkeleton, which never sweeps: the kit's design rules ban
 *   looping animation.
 * - empty: what is not there, and why, in words;
 * - failed: the reason, and a way to try again when there is one.
 *
 * Presentational (a molecule): the page decides which state applies, with
 * viewState() from @ryanhelms/mcp-kit/view.
 */
import { Button, EmptyState } from "../../atoms";
import type { SkeletonShape } from "@ryanhelms/mcp-kit/view";
import { ViewSkeleton } from "@ryanhelms/mcp-kit/view/react";

export type ViewStatusState = "loading" | "empty" | "failed";

export function ViewStatus({
  state,
  shape = "table",
  rows = 4,
  columns,
  loadingLabel = "Loading",
  emptyTitle,
  emptyBody,
  failureTitle = "This view could not load",
  failure,
  onRetry,
}: {
  state: ViewStatusState;
  /** The skeleton's shape: the layout the content will take. */
  shape?: SkeletonShape;
  /** How many skeleton rows to draw: the number of rows the view usually shows. */
  rows?: number;
  /** Table cells per skeleton row, or board columns. */
  columns?: number;
  /** What a screen reader hears while loading. */
  loadingLabel?: string;
  emptyTitle: string;
  emptyBody?: string;
  failureTitle?: string;
  /** The sentence to show when the view failed. */
  failure?: string;
  onRetry?: (() => void) | undefined;
}) {
  if (state === "loading") {
    return (
      <ViewSkeleton
        shape={shape}
        rows={rows}
        label={loadingLabel}
        {...(columns !== undefined ? { columns } : {})}
      />
    );
  }
  if (state === "empty") {
    return <EmptyState title={emptyTitle} body={emptyBody} role="status" />;
  }
  return (
    <EmptyState
      title={failureTitle}
      body={failure ?? "Something went wrong loading this view."}
      role="status"
      action={
        onRetry ? (
          <Button variant="secondary" onClick={onRetry}>
            Try again
          </Button>
        ) : undefined
      }
    />
  );
}
