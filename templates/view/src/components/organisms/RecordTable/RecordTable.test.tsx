import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RecordTable, type RecordColumn } from "./RecordTable";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const hosts: HTMLDivElement[] = [];
afterEach(() => hosts.splice(0).forEach((h) => h.remove()));

function render(ui: ReactNode) {
  const host = document.createElement("div");
  hosts.push(host);
  document.body.append(host);
  act(() => createRoot(host).render(ui));
  return host;
}

interface Row {
  id: string;
  title: string;
  owner?: string;
}
const ROWS: Row[] = [
  { id: "1", title: "Leak", owner: "Ana" },
  { id: "2", title: "Crack" },
];
const COLUMNS: RecordColumn<Row>[] = [
  { key: "title", label: "Title" },
  { key: "owner", label: "Owner", render: (r) => r.owner ?? "Nobody" },
];

describe("RecordTable", () => {
  it("draws one row per record, with a caption and column headers", () => {
    const el = render(
      <RecordTable
        caption="Open issues"
        columns={COLUMNS}
        rows={ROWS}
        rowKey={(r) => r.id}
        rowLabel={(r) => r.title}
      />,
    );
    expect(el.querySelector("caption")?.textContent).toBe("Open issues");
    expect([...el.querySelectorAll("th")].map((th) => th.textContent)).toEqual(["Title", "Owner"]);
    expect([...el.querySelectorAll("tbody tr")].map((tr) => tr.textContent)).toEqual([
      "LeakAna",
      "CrackNobody",
    ]);
  });

  it("selects a row with a button that says it is pressed", () => {
    const onSelect = vi.fn();
    const el = render(
      <RecordTable
        caption="c"
        columns={COLUMNS}
        rows={ROWS}
        rowKey={(r) => r.id}
        rowLabel={(r) => r.title}
        selectedKey="2"
        onSelect={onSelect}
      />,
    );
    const buttons = [...el.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")];
    expect(
      buttons.map((b) => [b.getAttribute("aria-label"), b.getAttribute("aria-pressed")]),
    ).toEqual([
      ["Select Leak", "false"],
      ["Select Crack", "true"],
    ]);
    act(() => buttons[0]?.click());
    expect(onSelect).toHaveBeenCalledWith(ROWS[0]);
  });

  it("offers Load more only when there is more, and not twice at once", () => {
    const onLoadMore = vi.fn();
    const none = render(
      <RecordTable
        caption="c"
        columns={COLUMNS}
        rows={ROWS}
        rowKey={(r) => r.id}
        rowLabel={(r) => r.title}
        onLoadMore={onLoadMore}
      />,
    );
    expect(none.textContent).not.toContain("Load more");
    const more = render(
      <RecordTable
        caption="c"
        columns={COLUMNS}
        rows={ROWS}
        rowKey={(r) => r.id}
        rowLabel={(r) => r.title}
        hasMore
        onLoadMore={onLoadMore}
      />,
    );
    act(() =>
      [...more.querySelectorAll("button")].find((b) => b.textContent === "Load more")?.click(),
    );
    expect(onLoadMore).toHaveBeenCalledTimes(1);
    const loading = render(
      <RecordTable
        caption="c"
        columns={COLUMNS}
        rows={ROWS}
        rowKey={(r) => r.id}
        rowLabel={(r) => r.title}
        hasMore
        loadingMore
        onLoadMore={onLoadMore}
      />,
    );
    const button = [...loading.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Loading more"),
    );
    expect(button?.disabled).toBe(true);
  });
});
