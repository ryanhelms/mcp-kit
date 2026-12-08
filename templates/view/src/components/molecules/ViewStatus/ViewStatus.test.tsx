import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ViewStatus } from "./ViewStatus";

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

describe("ViewStatus", () => {
  it("loading: a static skeleton in the content's shape, in a region named for what is loading", () => {
    const el = render(
      <ViewStatus
        state="loading"
        rows={3}
        columns={2}
        loadingLabel="Loading issues"
        emptyTitle="x"
      />,
    );
    const region = el.querySelector('[role="status"]');
    expect(region?.getAttribute("aria-label")).toBe("Loading issues");
    expect(region?.getAttribute("data-view-skeleton")).toBe("table");
    // A header and three rows of two cells, every one hidden from a screen reader.
    const bones = [...el.querySelectorAll("[data-view-bone]")];
    expect(bones).toHaveLength(8);
    expect(bones.every((b) => b.closest('[aria-hidden="true"]'))).toBe(true);
    // Nothing loops: no inline style animates.
    const styles = [...el.querySelectorAll("[style]")].map((e) => e.getAttribute("style") ?? "");
    expect(styles.filter((s) => /animation|infinite/.test(s))).toEqual([]);
  });

  it("loading: takes the shape it is given", () => {
    const el = render(<ViewStatus state="loading" shape="board" emptyTitle="x" />);
    expect(el.querySelector('[data-view-skeleton="board"]')).not.toBeNull();
  });

  it("empty: says what is not there", () => {
    const el = render(
      <ViewStatus
        state="empty"
        emptyTitle="No open issues"
        emptyBody="Nothing is waiting on anyone."
      />,
    );
    expect(el.textContent).toContain("No open issues");
    expect(el.textContent).toContain("Nothing is waiting on anyone.");
    expect(el.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it("failed: gives the reason, and Try again only when there is a way to", () => {
    const retry = vi.fn();
    const el = render(
      <ViewStatus state="failed" emptyTitle="x" failure="The vendor said 403." onRetry={retry} />,
    );
    expect(el.textContent).toContain("The vendor said 403.");
    act(() => el.querySelector("button")?.click());
    expect(retry).toHaveBeenCalledTimes(1);
    const noRetry = render(<ViewStatus state="failed" emptyTitle="x" />);
    expect(noRetry.querySelector("button")).toBeNull();
    expect(noRetry.textContent).toContain("Something went wrong");
    const titled = render(
      <ViewStatus state="failed" emptyTitle="x" failureTitle="Some issues could not be read" />,
    );
    expect(titled.textContent).toContain("Some issues could not be read");
  });
});
