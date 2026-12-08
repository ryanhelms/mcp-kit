import { afterAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import {
  defineView,
  prepareViews,
  registerViews,
  type AppToolDefinition,
  type ViewProgressReport,
  type ViewRunExtra,
  type ViewSet,
} from "../src/apps/index.js";
import { runHttp, type HttpHandle } from "../src/transport/http.js";

/*
 * A view's run() gets the request's progress token and the SDK's
 * sendNotification, and extra.reportProgress sends `notifications/progress`.
 *
 * Without it no connector could tell the host how far a slow read had got.
 * A host sends
 * `_meta.progressToken` on a tools/call when it wants progress, reads the SSE
 * reply as it arrives, and draws each `notifications/progress` naming its token
 * as the frame's status line and determinate bar. The last block below makes
 * that exact call over the kit's own HTTP transport.
 */

const HTML = "<!doctype html><html><head><title>Slow board</title></head><body></body></html>";

const OUTPUT = {
  type: "object",
  properties: { rows: { type: "array", items: { type: "string" } } },
  required: ["rows"],
} as const;

interface Ctx {
  /** Every extra a run received, in call order. */
  seen: Array<{ tool: string; extra: ViewRunExtra }>;
  /** What each run reports before it answers. */
  steps: ViewProgressReport[];
}

/** A run that records its extra, reports each step, then answers. */
function slowRun(tool: string) {
  return async (_args: unknown, ctx: Ctx, extra: ViewRunExtra) => {
    ctx.seen.push({ tool, extra });
    for (const step of ctx.steps) await extra.reportProgress?.(step);
    return { summary: `${tool}: 3 rows.`, data: { rows: ["a", "b", "c"] } };
  };
}

const pageTool: AppToolDefinition<Ctx> = {
  name: "acme_slow_board_page",
  description: "Next page of the slow board.",
  inputSchema: { type: "object", properties: {} },
  run: slowRun("acme_slow_board_page"),
};

/** An app tool no single view owns, as a server's own `<prefix>_view_fetch` is. */
const sharedTool: AppToolDefinition<Ctx> = {
  name: "acme_more",
  description: "More rows for any acme view.",
  inputSchema: { type: "object", properties: {} },
  run: slowRun("acme_more"),
};

const board = defineView<Ctx>({
  name: "acme_slow_board",
  title: "Slow board",
  description: "A board that reads many pages before it answers.",
  inputSchema: { type: "object", properties: {} },
  outputSchema: OUTPUT,
  html: { text: HTML },
  run: slowRun("acme_slow_board"),
  appTools: [pageTool],
});

const TOOLS = ["acme_slow_board", "acme_slow_board_page", "acme_more"] as const;

const THREE_STEPS: ViewProgressReport[] = [
  { done: 1, total: 3, message: "Read 1 of 3" },
  { done: 2, total: 3, message: "Read 2 of 3" },
  { done: 3, total: 3, message: "Read 3 of 3" },
];

let views: ViewSet<Ctx> | undefined;
function viewSet(): ViewSet<Ctx> {
  views ??= prepareViews<Ctx>([board], { prefix: "acme", appTools: [sharedTool] });
  return views;
}

function serverFor(ctx: Ctx): { server: McpServer; tools: Map<string, { handler: unknown }> } {
  const server = new McpServer({ name: "acme", version: "1.0.0" });
  const { tools } = registerViews(server, viewSet(), { writesEnabled: false, context: ctx });
  return { server, tools };
}

/** An in-memory client, with every message the client receives kept as it arrived. */
async function connected(ctx: Ctx) {
  const { server, tools } = serverFor(ctx);
  const client = new Client({ name: "t", version: "0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  const received: JSONRPCMessage[] = [];
  const deliver = ct.onmessage;
  ct.onmessage = (message, extra) => {
    received.push(message);
    deliver?.(message, extra);
  };
  return { client, server, tools, received };
}

function progressFrames(messages: readonly unknown[]): Array<Record<string, unknown>> {
  return messages
    .filter(
      (m): m is { method: string; params: Record<string, unknown> } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: unknown }).method === "notifications/progress",
    )
    .map((m) => m.params);
}

function text(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content.map((c) => c.text ?? "").join("\n");
}

describe("run() receives the caller's progress token and sendNotification", () => {
  it("the model tool, a view's app tool and a server-wide app tool alike", async () => {
    const ctx: Ctx = { seen: [], steps: [] };
    const { client } = await connected(ctx);
    for (const [i, name] of TOOLS.entries()) {
      const result = await client.callTool({
        name,
        arguments: {},
        _meta: { progressToken: `kit-test-${i}` },
      });
      expect(result.isError, text(result)).toBeFalsy();
    }
    expect(ctx.seen.map((s) => s.tool)).toEqual([...TOOLS]);
    for (const [i, { tool, extra }] of ctx.seen.entries()) {
      expect(extra.signal, tool).toBeInstanceOf(AbortSignal);
      expect(extra._meta?.progressToken, tool).toBe(`kit-test-${i}`);
      expect(typeof extra.sendNotification, tool).toBe("function");
      expect(typeof extra.reportProgress, tool).toBe("function");
    }
  });

  it("a numeric token reaches run() as the number the caller sent", async () => {
    const ctx: Ctx = { seen: [], steps: [] };
    const { client } = await connected(ctx);
    await client.callTool({ name: "acme_slow_board", arguments: {}, _meta: { progressToken: 7 } });
    expect(ctx.seen[0]?.extra._meta?.progressToken).toBe(7);
  });
});

describe("extra.reportProgress", () => {
  it("sends notifications/progress carrying the caller's token, the numbers and the message", async () => {
    const ctx: Ctx = { seen: [], steps: THREE_STEPS };
    const { client, received } = await connected(ctx);
    for (const name of TOOLS) {
      received.length = 0;
      const result = await client.callTool({
        name,
        arguments: {},
        _meta: { progressToken: `tok-${name}` },
      });
      expect(result.isError, text(result)).toBeFalsy();
      // toStrictEqual: no key beyond these, and none set to undefined.
      expect(progressFrames(received), name).toStrictEqual([
        { progressToken: `tok-${name}`, progress: 1, total: 3, message: "Read 1 of 3" },
        { progressToken: `tok-${name}`, progress: 2, total: 3, message: "Read 2 of 3" },
        { progressToken: `tok-${name}`, progress: 3, total: 3, message: "Read 3 of 3" },
      ]);
    }
  });

  it("omits total when the run gives none, and a message when it gives none", async () => {
    const ctx: Ctx = { seen: [], steps: [{ done: 40, message: "Read 40 rows" }, { done: 80 }] };
    const { client, received } = await connected(ctx);
    await client.callTool({
      name: "acme_slow_board",
      arguments: {},
      _meta: { progressToken: "t" },
    });
    const frames = progressFrames(received);
    expect(frames).toStrictEqual([
      { progressToken: "t", progress: 40, message: "Read 40 rows" },
      { progressToken: "t", progress: 80 },
    ]);
    for (const frame of frames) expect("total" in frame).toBe(false);
  });

  it("sends nothing to a caller that asked for no progress, and the call still answers", async () => {
    const ctx: Ctx = { seen: [], steps: THREE_STEPS };
    const { client, received } = await connected(ctx);
    for (const name of TOOLS) {
      const result = await client.callTool({ name, arguments: {} });
      expect(result.isError, text(result)).toBeFalsy();
      expect(text(result)).toBe(`${name}: 3 rows.`);
    }
    // The helper was there, and was called, and did nothing.
    expect(ctx.seen).toHaveLength(TOOLS.length);
    for (const { tool, extra } of ctx.seen) {
      expect(typeof extra.reportProgress, tool).toBe("function");
      expect(extra._meta?.progressToken, tool).toBeUndefined();
    }
    expect(progressFrames(received)).toEqual([]);
  });

  it("a sendNotification that rejects does not fail the tool", async () => {
    const ctx: Ctx = { seen: [], steps: THREE_STEPS };
    const { client, server } = await connected(ctx);
    // What a closed stream does: the SDK's sendNotification goes through
    // Protocol.notification, which throws "Not connected" once the transport is gone.
    let attempts = 0;
    server.server.notification = async () => {
      attempts += 1;
      throw new Error("Not connected");
    };
    for (const name of TOOLS) {
      const result = await client.callTool({
        name,
        arguments: {},
        _meta: { progressToken: `t-${name}` },
      });
      expect(result.isError, text(result)).toBeFalsy();
      expect(text(result)).toBe(`${name}: 3 rows.`);
    }
    // Each call tried once; after a failed send, the rest of that call's steps are dropped.
    expect(attempts).toBe(TOOLS.length);
  });

  it("a sendNotification that throws synchronously does not fail the tool", async () => {
    const ctx: Ctx = { seen: [], steps: THREE_STEPS };
    const { tools } = serverFor(ctx);
    let attempts = 0;
    const sendNotification = () => {
      attempts += 1;
      throw new Error("boom");
    };
    for (const name of TOOLS) {
      const handler = tools.get(name)?.handler as (
        args: Record<string, unknown>,
        extra: Record<string, unknown>,
      ) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>;
      const result = await handler(
        {},
        {
          signal: new AbortController().signal,
          requestId: 1,
          _meta: { progressToken: "t" },
          sendNotification,
        },
      );
      expect(result.isError, text(result)).toBeFalsy();
      expect(text(result)).toBe(`${name}: 3 rows.`);
    }
    expect(attempts).toBe(TOOLS.length);
  });

  it("drops a step whose done is not a finite number, and a total that is not one", async () => {
    const ctx: Ctx = {
      seen: [],
      steps: [
        { done: Number.NaN, total: 3 },
        { done: 1, total: Number.POSITIVE_INFINITY, message: "Read 1" },
      ],
    };
    const { client, received } = await connected(ctx);
    const result = await client.callTool({
      name: "acme_slow_board",
      arguments: {},
      _meta: { progressToken: "t" },
    });
    expect(result.isError, text(result)).toBeFalsy();
    expect(progressFrames(received)).toStrictEqual([
      { progressToken: "t", progress: 1, message: "Read 1" },
    ]);
  });
});

describe("end to end over the kit's HTTP transport", () => {
  const handles: HttpHandle[] = [];
  afterAll(async () => {
    await Promise.all(handles.map((h) => h.close()));
  });

  async function start(ctx: Ctx): Promise<string> {
    const handle = await runHttp({
      serverName: "acme",
      httpAuth: "local",
      httpPort: 0,
      buildServer: () => serverFor(ctx).server,
    });
    handles.push(handle);
    return `http://127.0.0.1:${handle.port}/mcp`;
  }

  /** The SSE reply as JSON-RPC messages, in the order they were sent. */
  function sseMessages(body: string): unknown[] {
    const out: unknown[] = [];
    for (const event of body.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      if (data) out.push(JSON.parse(data));
    }
    return out;
  }

  /** A tools/call as a host sends it. */
  async function platformCall(url: string, tool: string, progressToken?: string) {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: tool,
          arguments: {},
          ...(progressToken === undefined ? {} : { _meta: { progressToken } }),
        },
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    return sseMessages(await res.text());
  }

  it("an SDK client's onprogress hears every step, before the result, for each kind of tool", async () => {
    const ctx: Ctx = { seen: [], steps: THREE_STEPS };
    const url = await start(ctx);
    const client = new Client({ name: "caller", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    try {
      for (const name of TOOLS) {
        const heard: unknown[] = [];
        const result = await client.callTool({ name, arguments: {} }, undefined, {
          onprogress: (p) => heard.push(p),
        });
        expect(result.isError, text(result)).toBeFalsy();
        expect(heard, name).toStrictEqual([
          { progress: 1, total: 3, message: "Read 1 of 3" },
          { progress: 2, total: 3, message: "Read 2 of 3" },
          { progress: 3, total: 3, message: "Read 3 of 3" },
        ]);
      }
      // The SDK client sends its own request id as the token; run() saw it.
      for (const { tool, extra } of ctx.seen) {
        expect(typeof extra._meta?.progressToken, tool).toBe("number");
      }
    } finally {
      await client.close();
    }
  });

  it("a host's call shape: progress frames naming its token, then the response", async () => {
    const ctx: Ctx = { seen: [], steps: THREE_STEPS };
    const url = await start(ctx);
    for (const name of TOOLS) {
      const token = `kit-${process.pid}-${name}`;
      const messages = await platformCall(url, name, token);
      expect(messages, name).toHaveLength(4);
      expect(progressFrames(messages.slice(0, 3)), name).toStrictEqual([
        { progressToken: token, progress: 1, total: 3, message: "Read 1 of 3" },
        { progressToken: token, progress: 2, total: 3, message: "Read 2 of 3" },
        { progressToken: token, progress: 3, total: 3, message: "Read 3 of 3" },
      ]);
      const response = messages[3] as { id?: unknown; result?: unknown };
      expect(response.id).toBe(2);
      expect(text(response.result)).toBe(`${name}: 3 rows.`);
    }
  });

  it("a host's call with no token: the response alone, no progress frames", async () => {
    const ctx: Ctx = { seen: [], steps: THREE_STEPS };
    const url = await start(ctx);
    for (const name of TOOLS) {
      const messages = await platformCall(url, name);
      expect(progressFrames(messages), name).toEqual([]);
      expect(messages, name).toHaveLength(1);
      expect(text((messages[0] as { result?: unknown }).result)).toBe(`${name}: 3 rows.`);
    }
    for (const { tool, extra } of ctx.seen) {
      expect(typeof extra.reportProgress, tool).toBe("function");
    }
  });
});
