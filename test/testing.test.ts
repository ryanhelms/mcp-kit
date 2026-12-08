import { describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { defineView, registerViews, type ViewDefinition } from "../src/apps/index.js";
import { ViewAssertionError, callView, readViewResource } from "../src/testing/index.js";

/*
 * @ryanhelms/mcp-kit/testing, the assertions a server's own
 * view tests use. Each check is shown passing on a good view and failing, with
 * its own message, on a view broken in exactly that way.
 */

const HTML = "<!doctype html><html><head><title>Board</title></head><body></body></html>";

const OUT = {
  type: "object",
  properties: {
    rows: {
      type: "array",
      items: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    },
  },
  required: ["rows"],
} as const;

function view(overrides: Partial<ViewDefinition<object>> = {}): ViewDefinition<object> {
  return defineView<object>({
    name: "acme_board",
    title: "Board",
    description: "A board.",
    outputSchema: OUT,
    html: { text: HTML },
    run: async () => ({ summary: "1 row.", data: { rows: [{ id: "1" }] } }),
    ...overrides,
  });
}

function server(def: ViewDefinition<object>, validateData: "error" | "warn" | "off" = "off") {
  const s = new McpServer({ name: "acme", version: "1.0.0" });
  registerViews(s, [def], { prefix: "acme", writesEnabled: false, context: {}, validateData });
  return s;
}

async function problems(run: () => Promise<unknown>): Promise<string[]> {
  try {
    await run();
  } catch (err) {
    if (err instanceof ViewAssertionError) return err.problems;
    throw err;
  }
  return [];
}

describe("callView", () => {
  it("returns the summary, the data and the tool for a good view", async () => {
    const call = await callView(server(view()), "acme_board");
    expect(call.summary).toBe("1 row.");
    expect(call.data).toEqual({ rows: [{ id: "1" }] });
    expect(call.resourceUri).toBe("ui://acme/board/v1");
  });

  it("can call the same server twice", async () => {
    const s = server(view());
    await callView(s, "acme_board");
    await expect(callView(s, "acme_board")).resolves.toMatchObject({ summary: "1 row." });
  });

  it("fails when the data does not match the listed outputSchema", async () => {
    // validateData "off" lets the server send it; callView still catches it.
    const bad = view({ run: async () => ({ summary: "x", data: { rows: [{ id: 1 }] } }) });
    const found = await problems(() => callView(server(bad), "acme_board"));
    expect(found.join("\n")).toMatch(/does not match its outputSchema/);
  });

  it("fails when the data is over the UI budget given", async () => {
    const found = await problems(() =>
      callView(server(view()), "acme_board", {}, { uiBudgetBytes: 4 }),
    );
    expect(found.join("\n")).toMatch(/over the 4-byte UI budget/);
  });

  it("fails for a tool that is not a view, and for an error result", async () => {
    const s = new McpServer({ name: "acme", version: "1.0.0" });
    s.registerTool("acme_plain", { description: "Plain." }, async () => ({
      content: [{ type: "text", text: "hi" }],
    }));
    expect((await problems(() => callView(s, "acme_plain"))).join("\n")).toMatch(
      /no _meta.ui.resourceUri/,
    );
    const failing = view({
      run: async () => {
        throw new Error("Procore said 500.");
      },
    });
    expect((await problems(() => callView(server(failing), "acme_board"))).join("\n")).toMatch(
      /returned an error: Internal error in acme_board/,
    );
  });

  it("fails for a tool the server does not list", async () => {
    expect((await problems(() => callView(server(view()), "acme_nope"))).join("\n")).toMatch(
      /not listed/,
    );
  });
});

describe("readViewResource", () => {
  it("returns the HTML and the CSP of a good view", async () => {
    const read = await readViewResource(server(view()), "ui://acme/board/v1");
    expect(read.html).toBe(HTML);
    expect(read.csp).toEqual({
      connectDomains: [],
      resourceDomains: [],
      frameDomains: [],
      baseUriDomains: [],
    });
  });

  it("fails on a CSP host the test did not allow, and passes when it is allowed", async () => {
    const s = () => server(view({ csp: { connectDomains: ["https://api.procore.com"] } }));
    expect((await problems(() => readViewResource(s(), "ui://acme/board/v1"))).join("\n")).toMatch(
      /connectDomains lists https:\/\/api.procore.com, which the test did not allow/,
    );
    await expect(
      readViewResource(s(), "ui://acme/board/v1", {
        allowDomains: { connectDomains: ["https://api.procore.com"] },
      }),
    ).resolves.toMatchObject({ csp: { connectDomains: ["https://api.procore.com"] } });
  });

  it("fails for a URI the server does not list", async () => {
    expect(
      (await problems(() => readViewResource(server(view()), "ui://acme/other/v1"))).join("\n"),
    ).toMatch(/not listed/);
  });

  it("fails for a resource that is not an MCP App page", async () => {
    const s = new McpServer({ name: "acme", version: "1.0.0" });
    s.registerResource("plain", "ui://acme/plain/v1", { mimeType: "text/html" }, async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "text/html",
          text: "hello",
          _meta: { ui: { csp: { connectDomains: ["*"] } } },
        },
      ],
    }));
    const found = (await problems(() => readViewResource(s, "ui://acme/plain/v1"))).join("\n");
    expect(found).toMatch(/mimeType is text\/html, not text\/html;profile=mcp-app/);
    expect(found).toMatch(/is not an HTML document/);
    expect(found).toMatch(/connectDomains lists \*, which is not an explicit host/);
  });
});
