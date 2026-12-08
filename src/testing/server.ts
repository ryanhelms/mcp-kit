import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/*
 * Test helpers every server would otherwise write in its own test/helpers.ts.
 * Framework-neutral: they throw plain Errors.
 */

/** One request a fake fetch saw. */
export interface FakeFetchCall {
  url: string;
  init?: RequestInit;
}

/** A route's answer: a Response as is, or any other value as a 200 JSON body. */
export type FakeRoute = (url: string, init?: RequestInit) => Response | object;

export interface FakeFetchOptions {
  /** Every request is pushed here. */
  calls?: FakeFetchCall[];
  /** The answer when no route matches. Default a 404 JSON body. */
  fallback?: FakeRoute;
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * A fetch that never reaches the network. Routes match by URL substring,
 * longest first, so `/v1/pages/abc` wins over `/v1/pages`. Pass an array as
 * the second argument to record calls, or options.
 */
export function fakeFetch(
  routes: Record<string, FakeRoute>,
  callsOrOptions: FakeFetchCall[] | FakeFetchOptions = {},
): typeof fetch {
  const opts: FakeFetchOptions = Array.isArray(callsOrOptions)
    ? { calls: callsOrOptions }
    : callsOrOptions;
  const entries = Object.entries(routes).sort((a, b) => b[0].length - a[0].length);
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    opts.calls?.push(init === undefined ? { url } : { url, init });
    const route =
      entries.find(([needle]) => url.includes(needle))?.[1] ??
      opts.fallback ??
      (() => jsonResponse({ error: "not_found", message: `no fake route for ${url}` }, 404));
    const out = route(url, init);
    return out instanceof Response ? out : jsonResponse(out);
  }) as typeof fetch;
}

/** A client connected to `server` over an in-memory transport. */
export async function connectedClient(
  server: McpServer,
  info: { name: string; version: string } = { name: "mcp-kit-test-client", version: "0.0.0" },
): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client(info);
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function textOf(content: unknown): string {
  return (content as { type: string; text?: string }[])
    .map((c) => (c.type === "text" ? (c.text ?? "") : ""))
    .join("");
}

/** Calls a tool and parses its text as JSON. A tool error throws, with its text. */
export async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const result = await client.callTool({ name, arguments: args });
  const text = textOf(result.content);
  if (result.isError) throw new Error(text);
  return JSON.parse(text) as Record<string, unknown>;
}

/** Calls a tool that must fail and returns its error text. A success throws. */
export async function callToolExpectError(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<string> {
  const result = await client.callTool({ name, arguments: args });
  if (!result.isError) throw new Error(`expected ${name} to fail`);
  return textOf(result.content);
}
