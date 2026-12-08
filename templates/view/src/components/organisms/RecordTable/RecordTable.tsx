/* A table of records with a selection, per-row actions and "Load more".
 *
 * Reusable (an organism): rows, columns and actions arrive as inputs and
 * leave as callbacks. It never calls the host. Selecting a row is a button,
 * so it works from the keyboard, and the selected row says so with
 * aria-pressed rather than by colour alone.
 */
import type { ReactNode } from "react";
import { Button } from "../../atoms";
import s from "./RecordTable.module.css";

export interface RecordColumn<Row> {
  key: string;
  label: string;
  /** How to draw the cell. Without it the row's own value at `key` is shown as text. */
  render?: (row: Row) => ReactNode;
}

export function RecordTable<Row>({
  caption,
  columns,
  rows,
  rowKey,
  rowLabel,
  selectedKey,
  onSelect,
  rowActions,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
}: {
  /** Names the table for a screen reader; drawn visually hidden. */
  caption: string;
  columns: readonly RecordColumn<Row>[];
  rows: readonly Row[];
  rowKey: (row: Row) => string;
  /** The words for a row on its select button, such as the record's title. */
  rowLabel: (row: Row) => string;
  selectedKey?: string | undefined;
  onSelect?: ((row: Row) => void) | undefined;
  rowActions?: ((row: Row) => ReactNode) | undefined;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: (() => void) | undefined;
}) {
  return (
    <div className={s.wrap}>
      <table className={s.table}>
        <caption className={s.caption}>{caption}</caption>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} scope="col">
                {c.label}
              </th>
            ))}
            {rowActions ? (
              <th scope="col">
                <span className={s.caption}>Actions</span>
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const key = rowKey(row);
            const selected = key === selectedKey;
            return (
              <tr key={key} className={selected ? s.selected : undefined}>
                {columns.map((c, i) => (
                  <td key={c.key}>
                    {i === 0 && onSelect ? (
                      <button
                        type="button"
                        className={s.select}
                        aria-pressed={selected}
                        aria-label={`Select ${rowLabel(row)}`}
                        onClick={() => onSelect(row)}
                      >
                        {cell(row, c)}
                      </button>
                    ) : (
                      cell(row, c)
                    )}
                  </td>
                ))}
                {rowActions ? <td className={s.actions}>{rowActions(row)}</td> : null}
              </tr>
            );
          })}
        </tbody>
      </table>
      {hasMore && onLoadMore ? (
        <div className={s.more}>
          <Button
            variant="secondary"
            busy={loadingMore}
            disabled={loadingMore}
            onClick={onLoadMore}
          >
            {loadingMore ? "Loading more" : "Load more"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function cell<Row>(row: Row, column: RecordColumn<Row>): ReactNode {
  if (column.render) return column.render(row);
  const value = (row as Record<string, unknown>)[column.key];
  return value === undefined || value === null ? "" : String(value);
}
