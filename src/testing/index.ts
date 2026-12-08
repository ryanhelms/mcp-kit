/**
 * `@ryanhelms/mcp-kit/testing`: assertions for a server's own view tests.
 * The fake host for view tests is a separate, browser-safe subpath,
 * `@ryanhelms/mcp-kit/testing/host`, so a dev page can load it without
 * pulling in the MCP client and ajv.
 *
 * Framework-neutral: each assertion throws a `ViewAssertionError` listing
 * every problem it found, so a failing test names all of them at once.
 *
 * `callView` and `readViewResource` talk to the server through a real MCP
 * client over an in-memory transport, so they see exactly what a host sees in
 * `tools/list`, `tools/call` and `resources/read`, not the definitions.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolResultSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { MODEL_BUDGET_BYTES, UI_BUDGET_BYTES } from "../apps/budget.js";
import { clampBudget } from "../compaction/budget.js";
import { isExplicitHost } from "../apps/csp.js";
import { isHtmlDocument } from "../apps/html.js";
import { validateJson } from "../apps/schema.js";
import { MCP_APP_MIME_TYPE } from "../apps/contract/index.js";

export class ViewAssertionError extends Error {
  readonly problems: string[];
  constructor(subject: string, problems: string[]) {
    super(`${subject}:\n- ${problems.join("\n- ")}`);
    this.name = "ViewAssertionError";
    this.problems = problems;
  }
}

type Target = McpServer | Client;

const clients = new WeakMap<McpServer, Promise<Client>>();

/** One client per server: an McpServer takes one transport, so the client is kept. */
function clientFor(target: Target): Promise<Client> {
  if (target instanceof Client) return Promise.resolve(target);
  let client = clients.get(target);
  if (!client) {
    client = (async () => {
      const c = new Client({ name: "mcp-kit-testing", version: "1.0.0" });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await Promise.all([target.connect(serverSide), c.connect(clientSide)]);
      return c;
    })();
    clients.set(target, client);
  }
  return client;
}

function bytes(value: unknown): number {
  return new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value)).length;
}

function textOf(result: CallToolResult): string {
  return result.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

export interface ViewCall {
  result: CallToolResult;
  /** The model's copy: the text content. */
  summary: string;
  /** The view's copy: structuredContent. */
  data: unknown;
  meta: Record<string, unknown>;
  tool: Tool;
  resourceUri: string;
}

export interface CallViewOptions {
  /** The UI budget the data must fit. Default 64 KB; some hosts cap at 32 KB. */
  uiBudgetBytes?: number;
  /**
   * The model budget the summary must fit, for a view that sets
   * `modelBudgetBytes`. Default 8 KB. Clamped as the view's own is.
   */
  modelBudgetBytes?: number;
}

/**
 * Calls a view's model tool as a host would and checks the result: a view
 * tool (`_meta.ui.resourceUri`, visible to the model), no error, a non-empty
 * summary within the model budget (8 KB, or `modelBudgetBytes`), data that matches the listed
 * `outputSchema` and fits the UI budget.
 *
 * The call bypasses the SDK client's own output check, so a mismatch arrives
 * here and is reported by name rather than as a protocol error.
 */
export async function callView(
  target: Target,
  name: string,
  args: Record<string, unknown> = {},
  options: CallViewOptions = {},
): Promise<ViewCall> {
  const client = await clientFor(target);
  const tool = (await client.listTools()).tools.find((t) => t.name === name);
  if (!tool) throw new ViewAssertionError(name, ["the server has not listed this tool"]);
  const problems: string[] = [];
  const ui = (tool._meta?.ui ?? {}) as { resourceUri?: unknown; visibility?: unknown };
  const resourceUri = typeof ui.resourceUri === "string" ? ui.resourceUri : "";
  if (!resourceUri) problems.push("the tool has no _meta.ui.resourceUri, so it is not a view");
  if (Array.isArray(ui.visibility) && !ui.visibility.includes("model")) {
    problems.push('the tool is hidden from the model: its visibility lacks "model"');
  }

  const result = (await client.request(
    { method: "tools/call", params: { name, arguments: args } },
    CallToolResultSchema,
  )) as CallToolResult;
  const summary = textOf(result);
  const data = result.structuredContent;
  const meta = (result._meta ?? {}) as Record<string, unknown>;

  if (result.isError === true) {
    problems.push(`the tool returned an error: ${summary}`);
  } else {
    if (summary.trim() === "") problems.push("the summary is empty: the model would read nothing");
    const modelBudget =
      options.modelBudgetBytes === undefined
        ? MODEL_BUDGET_BYTES
        : clampBudget(options.modelBudgetBytes);
    if (bytes(summary) > modelBudget) {
      problems.push(
        `the summary is ${bytes(summary)} bytes, over the ${modelBudget}-byte model budget`,
      );
    }
    if (data === undefined || data === null || typeof data !== "object" || Array.isArray(data)) {
      problems.push("structuredContent is missing or not an object");
    } else {
      if (tool.outputSchema) {
        const check = validateJson(tool.outputSchema as Record<string, unknown>, data);
        if (!check.ok)
          problems.push(`structuredContent does not match its outputSchema: ${check.message}`);
      } else {
        problems.push("the tool lists no outputSchema");
      }
      const budget = options.uiBudgetBytes ?? UI_BUDGET_BYTES;
      if (bytes(data) > budget) {
        problems.push(
          `structuredContent is ${bytes(data)} bytes, over the ${budget}-byte UI budget`,
        );
      }
    }
  }
  if (problems.length > 0) throw new ViewAssertionError(name, problems);
  return { result, summary, data, meta, tool, resourceUri };
}

type CspList = "connectDomains" | "resourceDomains" | "frameDomains" | "baseUriDomains";
const CSP_LISTS: readonly CspList[] = [
  "connectDomains",
  "resourceDomains",
  "frameDomains",
  "baseUriDomains",
];

export interface ReadViewResourceOptions {
  /** Hosts the view may list, per CSP list. Default none: the minimal CSP. */
  allowDomains?: Partial<Record<CspList, readonly string[]>>;
}

export interface ViewResourceRead {
  html: string;
  mimeType: string;
  meta: Record<string, unknown>;
  csp: Partial<Record<CspList, string[]>>;
}

/**
 * Reads a view's `ui://` resource as a host would and checks it: listed by
 * the server, the MCP App mime type, a whole HTML document, and a CSP that
 * names only explicit hosts the test allows (none by default).
 */
export async function readViewResource(
  target: Target,
  uri: string,
  options: ReadViewResourceOptions = {},
): Promise<ViewResourceRead> {
  const client = await clientFor(target);
  const listed = (await client.listResources()).resources.some((r) => r.uri === uri);
  if (!listed) throw new ViewAssertionError(uri, ["the server has not listed this resource"]);
  const read = await client.readResource({ uri });
  const problems: string[] = [];
  if (read.contents.length !== 1)
    problems.push(`the resource has ${read.contents.length} contents, not 1`);
  const content = read.contents[0];
  const mimeType = content?.mimeType ?? "";
  const html = content && "text" in content && typeof content.text === "string" ? content.text : "";
  if (mimeType !== MCP_APP_MIME_TYPE)
    problems.push(`mimeType is ${mimeType || "missing"}, not ${MCP_APP_MIME_TYPE}`);
  if (!isHtmlDocument(html))
    problems.push("the text is not an HTML document (it must start with <!doctype html>)");

  const meta = (content?._meta ?? {}) as Record<string, unknown>;
  const declared = ((meta.ui as { csp?: unknown } | undefined)?.csp ?? {}) as Partial<
    Record<CspList, unknown>
  >;
  const csp: Partial<Record<CspList, string[]>> = {};
  for (const list of CSP_LISTS) {
    const value = declared[list];
    if (value === undefined) continue;
    if (!Array.isArray(value)) {
      problems.push(`${list} is not a list`);
      continue;
    }
    csp[list] = value.map(String);
    const allowed = new Set(options.allowDomains?.[list] ?? []);
    for (const source of csp[list]) {
      if (!isExplicitHost(source))
        problems.push(`${list} lists ${source}, which is not an explicit host`);
      else if (!allowed.has(source))
        problems.push(`${list} lists ${source}, which the test did not allow`);
    }
  }
  if (problems.length > 0) throw new ViewAssertionError(uri, problems);
  return { html, mimeType, meta, csp };
}

export * from "./server.js";
export * from "./catalog.js";
