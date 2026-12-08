import { preprocessCSS, resolveConfig } from "vite";
import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  MODEL_BUDGET_BYTES,
  defineView,
  findCssAnimation,
  fitMarkdown,
  noAnimationCss,
  prepareViews,
  registerViews,
  type ViewDefinition,
} from "../src/apps/index.js";
import { MAX_BUDGET_BYTES, MIN_BUDGET_BYTES } from "../src/compaction/budget.js";
import { op, resource } from "../src/catalog/index.js";
import { assertWritesFlagged, callView, unflaggedWrites } from "../src/testing/index.js";

/*
 * Views, login and site context:
 * - ViewDefinition.modelBudgetBytes: the summary's budget per view.
 * - fitMarkdown, with its cases.
 * - noAnimationCss: the PostCSS step servers each wrote.
 * - unflaggedWrites / assertWritesFlagged: every non-GET op is a write
 *   unless it is a declared read.
 */

const HTML = "<!doctype html><html><head><title>Page</title></head><body></body></html>";

function page(summary: string, extra: Partial<ViewDefinition<object>> = {}) {
  return defineView<object>({
    name: "acme_page",
    title: "Page",
    description: "One page.",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object", properties: {} },
    html: { text: HTML },
    run: async () => ({ summary, data: {} }),
    ...extra,
  });
}

async function call(view: ViewDefinition<object>) {
  const server = new McpServer({ name: "acme", version: "1.0.0" });
  registerViews(server, [view], { prefix: "acme", writesEnabled: false, context: {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(a);
  const res = await client.callTool({ name: "acme_page", arguments: {} });
  await client.close();
  return {
    text: (res.content as Array<{ text: string }>)[0]?.text ?? "",
    truncated: res._meta?.summaryTruncated,
  };
}

describe("A per-view model-text budget", () => {
  const long = "x".repeat(30_000);

  it("default: the summary is cut to the 8 KB model budget, as in 0.10", async () => {
    const out = await call(page(long));
    expect(Buffer.byteLength(out.text)).toBeLessThanOrEqual(MODEL_BUDGET_BYTES);
    expect(out.truncated).toBe(true);
  });

  it("modelBudgetBytes: a 30 KB summary reaches the model whole", async () => {
    const out = await call(page(long, { modelBudgetBytes: 32_768 }));
    expect(out.text).toBe(long);
    expect(out.truncated).not.toBe(true);
  });

  it("modelBudgetBytes can also tighten it", async () => {
    const out = await call(page("é".repeat(2000), { modelBudgetBytes: 1024 }));
    expect(Buffer.byteLength(out.text)).toBeLessThanOrEqual(1024);
    expect(out.text.endsWith("…")).toBe(true);
  });

  it("callView checks the summary against the view's own budget when told it", async () => {
    const server = new McpServer({ name: "acme", version: "1.0.0" });
    registerViews(server, [page(long, { modelBudgetBytes: 32_768 })], {
      prefix: "acme",
      writesEnabled: false,
      context: {},
    });
    await expect(callView(server, "acme_page")).rejects.toThrow(/over the 8192-byte model budget/);
    const ok = await callView(server, "acme_page", {}, { modelBudgetBytes: 32_768 });
    expect(ok.summary).toBe(long);
  });

  it("warns at registration when the two budgets exceed the wire limit", () => {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      prepareViews([page("s", { modelBudgetBytes: 20_000, uiBudgetBytes: 24_000 })], {
        prefix: "acme",
      });
      prepareViews([page("s", { modelBudgetBytes: 8_192, uiBudgetBytes: 20_000 })], {
        prefix: "acme",
      });
      // Unset model budget: no new warning, whatever the UI budget (0.10 output).
      prepareViews([page("s")], { prefix: "acme" });
    } finally {
      spy.mockRestore();
    }
    const warned = lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.level === "warn");
    expect(warned).toEqual([
      expect.objectContaining({
        message: "view budgets exceed the wire limit",
        view: "acme_page",
        modelBudgetBytes: 20_000,
        uiBudgetBytes: 24_000,
        wireLimitChars: 32_000,
      }),
    ]);
  });

  it("is clamped to the kit's budget range", async () => {
    const big = "y".repeat(MAX_BUDGET_BYTES + 5000);
    const out = await call(page(big, { modelBudgetBytes: 10_000_000 }));
    expect(Buffer.byteLength(out.text)).toBeLessThanOrEqual(MAX_BUDGET_BYTES);
    const tiny = await call(page("z".repeat(5000), { modelBudgetBytes: 1 }));
    expect(Buffer.byteLength(tiny.text)).toBeLessThanOrEqual(MIN_BUDGET_BYTES);
    expect(Buffer.byteLength(tiny.text)).toBeGreaterThan(MIN_BUDGET_BYTES - 8);
  });
});

describe("fitMarkdown", () => {
  it("fits Markdown to a byte budget on whole characters", () => {
    expect(fitMarkdown("short", 100)).toBe("short");
    const cut = fitMarkdown("é".repeat(100), 42);
    // 40 bytes of é (2 bytes each) and the two quotes.
    expect(cut).toBe("é".repeat(20));
    expect(fitMarkdown('"'.repeat(50), 22)).toBe('"'.repeat(10));
  });

  it("cuts on a line break when one is near, so the view does not end mid-word", () => {
    const md = `# Title\n\nfirst paragraph\n\n${"word ".repeat(200)}`;
    const cut = fitMarkdown(md, 400);
    expect(cut).toBe("# Title\n\nfirst paragraph\n");
    expect(Buffer.byteLength(JSON.stringify(cut))).toBeLessThanOrEqual(400);
  });

  it("never splits a surrogate pair", () => {
    const cut = fitMarkdown("😀".repeat(50), 30);
    expect([...cut].every((c) => c === "😀")).toBe(true);
  });
});

describe("noAnimationCss: the view build's PostCSS step", () => {
  const STYLESHEET = `
.keep { color: red; transition: color 120ms ease; }
.button[data-busy] > svg { animation: spin 1s linear infinite; }
.b::after { -webkit-animation: spin 1s linear infinite; animation-name: spin; animation-iteration-count: infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
@-webkit-keyframes spin { to { -webkit-transform: rotate(360deg); } }
`;

  // Through Vite's own CSS pipeline, as a view template's build runs it.
  async function run(css: string): Promise<string> {
    const config = await resolveConfig(
      { configFile: false, logLevel: "silent", css: { postcss: { plugins: [noAnimationCss()] } } },
      "build",
    );
    return (await preprocessCSS(css, "view.css", config)).code;
  }

  it("starts from a stylesheet that animates, so the check can fail", () => {
    expect(findCssAnimation(STYLESHEET).length).toBeGreaterThanOrEqual(5);
  });

  it("leaves no @keyframes and no animation, and keeps every other rule", async () => {
    const built = await run(STYLESHEET);
    expect(findCssAnimation(built)).toEqual([]);
    expect(built).not.toMatch(/keyframes|animation/i);
    expect(built).toMatch(/\.keep\s*\{[^}]*transition:\s*color/);
  });

  it("is a PostCSS plugin by name", () => {
    expect(noAnimationCss().postcssPlugin).toBe("mcp-kit-no-animation");
  });
});

describe("unflaggedWrites / assertWritesFlagged", () => {
  const ops = [
    ...resource(
      { group: "rfis", name: "rfis", title: "RFIs", collection: "/rfis", create: true },
      { prefix: "acme" },
    ),
    op({
      id: "search",
      group: "s",
      title: "Search",
      method: "POST",
      path: "/search",
      writes: false,
    }),
    op({ id: "sneaky", group: "s", title: "Sneaky", method: "PATCH", path: "/x", writes: false }),
  ];

  it("names every non-GET op not flagged as a write", () => {
    expect(unflaggedWrites(ops)).toEqual([
      "search (POST) is not flagged writes: true",
      "sneaky (PATCH) is not flagged writes: true",
    ]);
  });

  it("a declared read with a body is allowed; a stale declaration is named", () => {
    expect(unflaggedWrites(ops, { readsWithBody: ["search", "sneaky"] })).toEqual([]);
    expect(unflaggedWrites(ops, { readsWithBody: ["search", "sneaky", "gone"] })).toEqual([
      'readsWithBody names "gone", which is not a non-GET read in this catalog',
    ]);
  });

  it("assertWritesFlagged throws listing all of them, and passes a clean catalog", () => {
    expect(() => assertWritesFlagged(ops)).toThrow(/search \(POST\)[\s\S]*sneaky \(PATCH\)/);
    expect(() => assertWritesFlagged(ops, { readsWithBody: ["search", "sneaky"] })).not.toThrow();
    expect(() => assertWritesFlagged([])).toThrow(/no endpoints/);
  });
});
