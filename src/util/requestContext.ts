/* The request id.
 *
 * A host may mint one id per HTTP request and send it on every MCP call
 * as `x-request-id`. runHttp takes it from there — or mints one
 * when it is absent — and runs the whole request inside this context, so every
 * log line and audit entry written while the request is in flight carries it,
 * and a vendor client can forward it upstream (PolicyOptions.requestIdHeader).
 *
 * AsyncLocalStorage rather than a parameter, because the
 * logger has dozens of callers several layers below the
 * transport, and the one call site somebody forgot would be the line nobody
 * could correlate.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

const store = new AsyncLocalStorage<{ requestId: string }>();

/** The header a host sends and runHttp echoes. */
export const REQUEST_ID_HEADER = "x-request-id";

/**
 * What an incoming id may look like. The header is the caller's to set and it
 * lands in every log line, so anything that could forge a line (a newline) or
 * bloat every record is replaced rather than trusted.
 */
const SAFE = /^[A-Za-z0-9._:-]{1,128}$/;

/** The caller's `x-request-id` when it is a short plain token, else a new one. */
export function requestIdFrom(header: string | string[] | undefined): string {
  const given = Array.isArray(header) ? header[0] : header;
  return given !== undefined && SAFE.test(given) ? given : randomUUID();
}

/** Run `fn` with `requestId` as the current request's id. */
export function withRequestId<T>(requestId: string, fn: () => T): T {
  return store.run({ requestId }, fn);
}

/**
 * The current request's id, or undefined outside a request (startup, stdio, a
 * signal handler) — where borrowing some other request's id would be worse
 * than having none.
 */
export function currentRequestId(): string | undefined {
  return store.getStore()?.requestId;
}

/** `{ "x-request-id": id }` inside a request, `{}` outside one. */
export function requestIdHeader(): Record<string, string> {
  const id = currentRequestId();
  return id ? { [REQUEST_ID_HEADER]: id } : {};
}
