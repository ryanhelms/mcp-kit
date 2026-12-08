import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  checkViewInvariants,
  checkViewResult,
  defineView,
  findAnimation,
  findScriptAnimation,
  prepareViews,
  registerViews,
  type ViewDefinition,
  type ViewManifest,
} from "../src/apps/index.js";
import { buildCatalogIndex, op } from "../src/catalog/index.js";
import type { ViewInvariantRule } from "../src/apps/contract/index.js";

/*
 * checkViewInvariants. One test per rule, each watched red by
 * removing its check. The same function runs at startup (prepareViews,
 * createToolTable) and in the marketplace's lint_app, over view definitions
 * or over a live server's tools/list and resources/read.
 */

const HTML = "<!doctype html><html><body></body></html>";
const OUT = { type: "object", properties: { rows: { type: "array" } }, required: ["rows"] };

function view(overrides: Partial<ViewDefinition> = {}): ViewDefinition {
  return defineView({
    name: "acme_board",
    title: "Board",
    description: "A board.",
    outputSchema: OUT,
    html: { text: HTML },
    run: async () => ({ summary: "ok", data: { rows: [] } }),
    ...overrides,
  });
}

const CATALOG = buildCatalogIndex([
  op({
    id: "issues.list",
    group: "issues",
    title: "List",
    method: "GET",
    path: "p/{project_id}/i",
  }),
  op({
    id: "issues.create",
    group: "issues",
    title: "Make",
    method: "POST",
    path: "p/{project_id}/i",
  }),
  op({
    id: "issues.search",
    group: "issues",
    title: "Search",
    method: "POST",
    path: "p/{project_id}/search",
    writes: false,
  }),
]);

function rules(
  views: ViewDefinition[],
  extra: Partial<Parameters<typeof checkViewInvariants>[1]> = {},
) {
  const result = checkViewInvariants(views, { prefix: "acme", catalog: CATALOG, ...extra });
  return result.violations.map((v) => v.rule);
}

function only(rule: ViewInvariantRule, views: ViewDefinition[], extra = {}) {
  expect(rules(views, extra)).toEqual([rule]);
}

describe("checkViewInvariants over definitions", () => {
  it("passes a well-formed view", () => {
    expect(checkViewInvariants([view()], { prefix: "acme" })).toEqual({ ok: true, violations: [] });
  });

  it("prefix: the model tool and every app tool carry the server prefix", () => {
    only("prefix", [view({ name: "other_board" })]);
    only("prefix", [
      view({
        appTools: [
          { name: "page", description: "p", run: async () => ({ summary: "s", data: {} }) },
        ],
      }),
    ]);
  });

  it("unique-name: two views, or a view and a vendor tool, cannot share a name", () => {
    only("unique-name", [view(), view()]);
    only("unique-name", [view()], { reservedNames: ["acme_board"] });
  });

  it("versioned-uri: the major must be a positive integer, and the view name a URI segment", () => {
    only("versioned-uri", [view({ major: 0 })]);
    only("versioned-uri", [view({ major: 1.5 })]);
    only("versioned-uri", [view({ name: "acme_Board!" })]);
  });

  it("html: the view's HTML is a non-empty HTML5 document", () => {
    only("html", [view({ html: { text: "" } })]);
    only("html", [view({ html: { text: "<p>no doctype</p>" } })]);
  });

  it("output-schema: the model tool declares an object outputSchema", () => {
    only("output-schema", [view({ outputSchema: { type: "array" } })]);
  });

  it("model-visible: the model tool's visibility includes the model", () => {
    only("model-visible", [view({ visibility: ["app"] })]);
    only("model-visible", [view({ meta: { ui: { visibility: ["app"] } } })]);
  });

  it("app-only-hidden: an app tool cannot be offered to the model", () => {
    only("app-only-hidden", [
      view({
        appTools: [
          {
            name: "acme_board_page",
            description: "p",
            meta: { ui: { visibility: ["model", "app"] } },
            run: async () => ({ summary: "s", data: {} }),
          },
        ],
      }),
    ]);
  });

  it("write-prefix: a write app tool's description starts with [WRITE]", () => {
    only("write-prefix", [
      view({
        appTools: [
          {
            name: "acme_board_close",
            description: "Closes it.",
            write: true,
            run: async () => ({ summary: "s", data: {} }),
          },
        ],
      }),
    ]);
  });

  it("csp-explicit-host: no wildcard, no scheme-only source, no keyword, no path", () => {
    for (const bad of [
      "*",
      "https://*.example.com",
      "https:",
      "'self'",
      "data:",
      "http://api.example.com",
      "https://api.example.com/v1",
      "api.example.com",
    ]) {
      expect(rules([view({ csp: { connectDomains: [bad] } })]), bad).toEqual(["csp-explicit-host"]);
    }
    for (const bad of ["*"]) {
      expect(rules([view({ csp: { resourceDomains: [bad] } })]), bad).toEqual([
        "csp-explicit-host",
      ]);
      expect(rules([view({ csp: { frameDomains: [bad] } })]), bad).toEqual(["csp-explicit-host"]);
      expect(rules([view({ csp: { baseUriDomains: [bad] } })]), bad).toEqual(["csp-explicit-host"]);
    }
    expect(
      rules([
        view({
          csp: {
            connectDomains: [
              "https://api.example.com",
              "wss://live.example.com",
              "http://localhost:5173",
            ],
            resourceDomains: ["https://cdn.example.com:8443"],
          },
        }),
      ]),
    ).toEqual([]);
  });

  it("endpoints: declared reads exist and are GETs; declared writes exist and are writes", () => {
    only("endpoints", [view({ endpoints: ["issues.missing"] })]);
    only("endpoints", [view({ endpoints: ["issues.create"] })]);
    only("endpoints", [view({ writeEndpoints: ["issues.list"] })]);
    expect(
      rules([view({ endpoints: ["issues.list"], writeEndpoints: ["issues.create"] })]),
    ).toEqual([]);
  });

  it("endpoints: a writes:false read of any method is a read", () => {
    expect(rules([view({ endpoints: ["issues.search"] })])).toEqual([]);
    only("endpoints", [view({ writeEndpoints: ["issues.search"] })]);
  });

  it("endpoints: a server with no catalog cannot declare any", () => {
    expect(
      checkViewInvariants([view({ endpoints: ["issues.list"] })], {
        prefix: "acme",
      }).violations.map((v) => v.rule),
    ).toEqual(["endpoints"]);
  });
});

async function listing(writesEnabled: boolean, views: ViewDefinition[]): Promise<ViewManifest> {
  const server = new McpServer({ name: "acme", version: "1" });
  registerViews(server, views, { prefix: "acme", writesEnabled, context: {} });
  const client = new Client({ name: "t", version: "0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  const tools = (await client.listTools()).tools;
  const resources = [];
  for (const r of (await client.listResources()).resources) {
    resources.push(...(await client.readResource({ uri: r.uri })).contents);
  }
  return { tools, resources } as ViewManifest;
}

describe("checkViewInvariants over a live listing (what lint_app runs)", () => {
  const withWrite = view({
    appTools: [
      {
        name: "acme_board_close",
        description: "[WRITE] Close.",
        write: true,
        run: async () => ({ summary: "s", data: {} }),
      },
    ],
  });

  it("passes what registerViews serves", async () => {
    const manifest = await listing(true, [withWrite]);
    expect(checkViewInvariants(manifest, { prefix: "acme", writesEnabled: true })).toEqual({
      ok: true,
      violations: [],
    });
  });

  it("write-gate: a listing made with writes on fails a check that says writes are off", async () => {
    const manifest = await listing(true, [withWrite]);
    const result = checkViewInvariants(manifest, { prefix: "acme", writesEnabled: false });
    expect(result.violations.map((v) => v.rule)).toEqual(["write-gate"]);
  });

  it("app-only-hidden and write-prefix on a hand-made listing", () => {
    const manifest: ViewManifest = {
      tools: [
        {
          name: "acme_helper",
          description: "Helps.",
          annotations: { readOnlyHint: true },
          _meta: { ui: { visibility: ["model", "app"] } },
        },
        {
          name: "acme_move",
          description: "Moves a card.",
          annotations: { readOnlyHint: false },
          _meta: { ui: {} },
        },
      ],
      resources: [],
    };
    expect(
      checkViewInvariants(manifest, { prefix: "acme", writesEnabled: true }).violations.map(
        (v) => v.rule,
      ),
    ).toEqual(["app-only-hidden", "write-prefix"]);
  });

  it('write-prefix: a [WRITE] app tool with no visibility is refused: it must list "app" itself', () => {
    const manifest: ViewManifest = {
      tools: [
        {
          name: "acme_move",
          description: "[WRITE] Moves a card.",
          annotations: { readOnlyHint: false },
          _meta: { ui: {} },
        },
      ],
      resources: [],
    };
    const result = checkViewInvariants(manifest, { prefix: "acme", writesEnabled: true });
    expect(result.violations).toEqual([
      expect.objectContaining({
        rule: "write-prefix",
        message: expect.stringMatching(/explicitly/),
      }),
    ]);
  });

  it("html: a listed tool must point at a served resource, and the resource must be an MCP App page", () => {
    const page = "<!doctype html><html><body></body></html>";
    const manifest: ViewManifest = {
      tools: [
        {
          name: "acme_board",
          description: "Board.",
          annotations: { readOnlyHint: true },
          outputSchema: { type: "object" },
          _meta: { ui: { resourceUri: "ui://acme/board/v1", visibility: ["model", "app"] } },
        },
      ],
      resources: [{ uri: "ui://acme/other/v1", mimeType: "text/html", text: page }],
    };
    const html = checkViewInvariants(manifest, { prefix: "acme", writesEnabled: true })
      .violations.filter((v) => v.rule === "html")
      .map((v) => `${v.subject}: ${v.message}`);
    expect(html).toEqual([
      expect.stringMatching(
        /^ui:\/\/acme\/board\/v1: acme_board points at a resource the server does not serve/,
      ),
      expect.stringMatching(
        /^ui:\/\/acme\/other\/v1: the resource's MIME type must be text\/html;profile=mcp-app/,
      ),
    ]);
  });
});

describe("checkViewResult (per call)", () => {
  const tool = { name: "acme_board", outputSchema: OUT };

  it("summary: a result with no text is a violation", () => {
    const r = checkViewResult(tool, { content: [], structuredContent: { rows: [] } });
    expect(r.violations.map((v) => v.rule)).toEqual(["summary"]);
  });

  it("data-schema: structuredContent must match the outputSchema", () => {
    const r = checkViewResult(tool, {
      content: [{ type: "text", text: "ok" }],
      structuredContent: { rows: "nope" },
    });
    expect(r.violations.map((v) => v.rule)).toEqual(["data-schema"]);
  });

  it("passes a good result", () => {
    expect(
      checkViewResult(tool, {
        content: [{ type: "text", text: "ok" }],
        structuredContent: { rows: [] },
      }),
    ).toEqual({ ok: true, violations: [] });
  });
});

/*
 * The no-animation rule. The kit's design rules ban looping animation, so a view
 * loads with a static skeleton and real progress. The rule reads the view's
 * HTML: its <style> blocks, its style attributes and its inline scripts.
 */
describe("no-animation: a view's HTML carries no CSS animation", () => {
  const page = (body: string) => `<!doctype html><html><head>${body}</head><body></body></html>`;
  const animated = (html: string) => rules([view({ html: { text: html } })]);

  it("passes a page with no animation, and one that switches animation off", () => {
    expect(animated(page("<style>.a{color:red}</style>"))).toEqual([]);
    expect(
      animated(
        page(
          "<style>@media (prefers-reduced-motion){*{animation:none!important;transition:none!important}}</style>",
        ),
      ),
    ).toEqual([]);
    // A one-shot transition is not a loop.
    expect(animated(page("<style>.a{transition:background-color .1s ease}</style>"))).toEqual([]);
  });

  it("fails @keyframes, an animation declaration and anything infinite, in a stylesheet", () => {
    expect(animated(page("<style>@keyframes spin{to{transform:rotate(1turn)}}</style>"))).toEqual([
      "no-animation",
    ]);
    expect(animated(page("<style>.s{animation:spin 1s linear}</style>"))).toEqual(["no-animation"]);
    expect(animated(page("<style>.s{animation-name:spin}</style>"))).toEqual(["no-animation"]);
    expect(animated(page("<style>.s{animation-iteration-count:infinite}</style>"))).toEqual([
      "no-animation",
    ]);
    expect(animated(page("<style>.s{transition:opacity 1s infinite}</style>"))).toEqual([
      "no-animation",
    ]);
  });

  it("fails one in a style attribute, and one a script would inject or set", () => {
    expect(animated(page('<div style="animation: pulse 2s infinite"></div>'))).toEqual([
      "no-animation",
    ]);
    expect(
      animated(
        page(
          '<script>document.head.append(Object.assign(document.createElement("style"),{textContent:"@keyframes x{}"}))</script>',
        ),
      ),
    ).toEqual(["no-animation"]);
    expect(animated(page('<script>const s={animation:"x 1s infinite"};</script>'))).toEqual([
      "no-animation",
    ]);
    expect(
      animated(page("<script>el.animate([],{duration:900,iterations:Infinity})</script>")),
    ).toEqual(["no-animation"]);
  });

  it("names what it found, and runs over a live listing too", () => {
    const html = page(
      "<style>._sk{animation:2.4s cubic-bezier(.45,0,.25,1) infinite _sweep}@keyframes _sweep{}</style>",
    );
    const [v] = checkViewInvariants([view({ html: { text: html } })], {
      prefix: "acme",
    }).violations;
    expect(v).toMatchObject({ rule: "no-animation", subject: "ui://acme/board/v1" });
    expect(v?.message).toMatch(/@keyframes _sweep/);
    expect(v?.message).toMatch(/animation: 2\.4s/);
    const manifest: ViewManifest = {
      tools: [],
      resources: [{ uri: "ui://acme/board/v1", mimeType: "text/html;profile=mcp-app", text: html }],
    };
    expect(
      checkViewInvariants(manifest, { prefix: "acme", writesEnabled: false }).violations.map(
        (x) => x.rule,
      ),
    ).toEqual(["no-animation"]);
  });

  it("reads hostile HTML in linear time: an unterminated comment, <style> or <script>", () => {
    // A lazy [\s\S]*? pattern runs in quadratic time on these (CodeQL's
    // polynomial-regex finding on this PR): measured in Node 24, the old
    // comment pattern took 1 s at 120,000 characters and four times that at
    // double. Each input here is about 400,000 characters.
    const hostile = [
      `<style>/*${"a/*".repeat(133_000)}</style>`,
      "<style>".repeat(57_000),
      "<script>".repeat(50_000),
      `<script>${"</script".repeat(50_000)}`,
    ];
    for (const html of hostile) {
      const started = performance.now();
      findAnimation(html);
      expect(performance.now() - started).toBeLessThan(1_000);
    }
    // And still finds what is there, after an element left open.
    expect(findAnimation("<style>.a{animation:x 1s}").map((f) => f.found)).toEqual([
      "animation: x 1s",
    ]);
    expect(findAnimation("<script>el.animate([],{iterations:Infinity})")).toHaveLength(1);
  });

  it("finds nothing in the code every view bundles: React DOM, ext-apps and the kit's own view build", () => {
    // A scanner that cried wolf on a library would fail every view; this is
    // the false-positive guard. npm test builds dist/ first.
    const req = createRequire(import.meta.url);
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    // The packages export no cjs/ subpath, so read beside their package.json.
    const pkg = (name: string) => dirname(req.resolve(`${name}/package.json`));
    const files = [
      join(pkg("react-dom"), "cjs", "react-dom-client.production.js"),
      join(pkg("react"), "cjs", "react.production.js"),
      join(dirname(req.resolve("@modelcontextprotocol/ext-apps")), "app.js"),
      join(root, "dist", "view", "index.js"),
      join(root, "dist", "view", "react.js"),
    ];
    for (const file of files) {
      expect({ file, found: findScriptAnimation(readFileSync(file, "utf8")) }).toEqual({
        file,
        found: [],
      });
    }
  });
});

describe("no-animation at startup", () => {
  const html =
    "<!doctype html><html><head><style>.s{animation:spin 1s infinite}</style></head><body></body></html>";

  it("logs it and starts, by default: a component library may ship looping CSS in a view", () => {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      expect(() =>
        prepareViews([view({ html: { text: html } })], { prefix: "acme" }),
      ).not.toThrow();
    } finally {
      spy.mockRestore();
    }
    const warned = lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.level === "warn");
    expect(warned).toEqual([
      expect.objectContaining({
        message: "view breaks no-animation",
        view: "ui://acme/board/v1",
        problem: expect.stringMatching(/animation: spin 1s infinite/),
      }),
    ]);
  });

  it("refuses to start when the server asks it to", () => {
    expect(() =>
      prepareViews([view({ html: { text: html } })], { prefix: "acme", refuseAnimation: true }),
    ).toThrow(/\[no-animation\] ui:\/\/acme\/board\/v1/);
  });

  it("still refuses every other rule by default", () => {
    expect(() =>
      prepareViews([view({ name: "other_board", html: { text: html } })], { prefix: "acme" }),
    ).toThrow(/\[prefix\]/);
  });
});
