/* The dev host page: the built view in a sandboxed iframe, driven by the
 * kit's fake host, as a real host's app frame would drive it.
 *
 * - The view is the built single file (npm run build), read fresh on every
 *   load and set as srcdoc under sandbox="allow-scripts" with the host's
 *   default CSP, so what works here works under the real host's rules.
 *   Rebuild, then press a scenario button to see the change.
 * - The fake host refuses what a host must refuse: a tool without "app" in
 *   its visibility, and a style variable outside the spec. It also names the
 *   calling view in view_fetch's `view`, whatever the view sent.
 * - Everything the view sends is listed on the right.
 * - Pending sends the tool's input and holds its result, as a host does
 *   while a call runs: the view should show its static skeleton. Reading
 *   answers each further page after a pause, to watch rows append and the bar
 *   count up; Page fails fails the second page, to see Try again.
 */
import { PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { createFakeHost, type FakeHost } from "@ryanhelms/mcp-kit/testing/host";
import { FIRST_PAGE, TOOLS, boardResult, viewFetch } from "./sample";
import { VIEW } from "../src/view.config";

// The default CSP a host applies to a view with no declared domains.
const CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:";

// A host palette, to see the kit's adapter carry host colours onto the tokens.
const PALETTE = {
  light: {
    "--color-background-primary": "#fbf7f2",
    "--color-text-primary": "#2b2118",
    "--color-border-primary": "#e4d8c9",
    "--border-radius-md": "10px",
  },
  dark: {
    "--color-background-primary": "#1f1a16",
    "--color-text-primary": "#f3ebe2",
    "--color-border-primary": "#4a3f35",
    "--border-radius-md": "10px",
  },
};

const iframe = document.getElementById("view") as HTMLIFrameElement;
const log = document.getElementById("log") as HTMLOListElement;
const dark = document.getElementById("dark") as HTMLInputElement;
const palette = document.getElementById("palette") as HTMLInputElement;

const params = new URLSearchParams(location.search);
dark.checked = params.get("theme") === "dark";
palette.checked = params.get("palette") === "1";

function note(what: string, detail: unknown): void {
  const li = document.createElement("li");
  li.textContent = `${what}: ${JSON.stringify(detail)}`;
  log.prepend(li);
}

function context(): McpUiHostContext {
  const theme = dark.checked ? "dark" : "light";
  document.body.dataset.theme = theme;
  // ext-apps 1.7.5 types McpUiStyles as a record of every key, though a host
  // may send any subset; hence the cast.
  const variables = (palette.checked ? PALETTE[theme] : {}) as NonNullable<
    McpUiHostContext["styles"]
  >["variables"];
  return { theme, styles: { variables } };
}

let host: FakeHost | undefined;

async function load(scenario: string): Promise<void> {
  await host?.close();
  log.replaceChildren();
  const built = await fetch("/__view.html", { cache: "no-store" });
  if (!built.ok) {
    note("load", await built.text());
    return;
  }
  const html = (await built.text()).replace(
    /<head>/i,
    `<head><meta http-equiv="Content-Security-Policy" content="${CSP}">`,
  );
  // The transport must listen before the view starts its handshake.
  iframe.srcdoc = "";
  await new Promise((r) => setTimeout(r, 0));
  const target = iframe.contentWindow as Window;
  let failedOnce = false;
  host = createFakeHost(new PostMessageTransport(target, target), {
    tools: TOOLS,
    callingView: VIEW.view,
    hostContext: context(),
    handlers: {
      acme_view_fetch: async (args) => {
        note("tools/call acme_view_fetch", args);
        const offset = (args.args as { offset?: string } | undefined)?.offset;
        if (scenario === "reading") await new Promise((r) => setTimeout(r, 900));
        if (scenario === "page-fails" && offset === "10" && !failedOnce) {
          failedOnce = true; // Try again then succeeds.
          return {
            isError: true,
            content: [{ type: "text", text: "Acme timed out reading this page." }],
          };
        }
        return viewFetch(args);
      },
    },
  });
  const current = host;
  iframe.srcdoc = html;
  await current.initialized;
  note("ui/initialize", "done");
  // The host sends the input when the call's arguments are complete, and
  // holds the result until the call finishes.
  const held = await current.holdResult({ project_id: FIRST_PAGE.project.id });
  if (["ready", "reading", "page-fails"].includes(scenario)) await held.release(boardResult());
  if (scenario === "empty") {
    await held.release(boardResult({ ...FIRST_PAGE, rows: [], total: 0, nextOffset: undefined }));
  }
  if (scenario === "failed") await held.fail("Acme said 403: you cannot see this project.");
  // "pending" never releases the result, so the skeleton stays.
  const watch = () => {
    if (host !== current) return;
    for (const m of current.messages.splice(0)) note("ui/message", m.content);
    for (const c of current.modelContext.splice(0)) note("ui/update-model-context", c);
    for (const l of current.links.splice(0)) note("ui/open-link", l);
    // Size the frame as a host does, from the view's size-changed notices.
    const size = current.sizes.splice(0).at(-1);
    if (size?.height) iframe.style.height = `${Math.min(Math.max(size.height, 120), 1200)}px`;
    setTimeout(watch, 200);
  };
  watch();
}

for (const input of [dark, palette]) {
  input.addEventListener("change", () => host?.setHostContext(context()));
}
for (const button of document.querySelectorAll<HTMLButtonElement>("[data-scenario]")) {
  button.addEventListener("click", () => void load(button.dataset.scenario ?? "ready"));
}
void load(params.get("scenario") ?? "ready");
