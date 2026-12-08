import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { ViewFrame } from "./ViewFrame";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const hosts: HTMLDivElement[] = [];
afterEach(() => hosts.splice(0).forEach((h) => h.remove()));

function render(ui: ReactNode) {
  const host = document.createElement("div");
  hosts.push(host);
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(ui));
  return host;
}

describe("ViewFrame", () => {
  it("draws the title, the body and the footer", () => {
    const el = render(
      <ViewFrame title="Issue board" footer="Updated just now">
        <p>rows</p>
      </ViewFrame>,
    );
    expect(el.querySelector("h2")?.textContent).toBe("Issue board");
    expect(el.querySelector("section")?.textContent).toBe("rows");
    expect(el.querySelector("footer")?.textContent).toBe("Updated just now");
  });

  it("marks the body busy only while loading", () => {
    const busy = render(
      <ViewFrame title="t" busy>
        <p />
      </ViewFrame>,
    );
    expect(busy.querySelector("section")?.getAttribute("aria-busy")).toBe("true");
    const idle = render(
      <ViewFrame title="t">
        <p />
      </ViewFrame>,
    );
    expect(idle.querySelector("section")?.hasAttribute("aria-busy")).toBe(false);
    expect(idle.querySelector("footer")).toBeNull();
  });
});
