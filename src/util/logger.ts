import { currentRequestId } from "./requestContext.js";

export type LogLevel = "error" | "warn" | "info" | "debug";

export const LOG_LEVELS: readonly LogLevel[] = ["error", "warn", "info", "debug"];

const ORDER: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };

let activeLevel: LogLevel = "info";

export function setLogLevel(level: LogLevel): void {
  activeLevel = level;
}

// stdout carries the MCP stdio protocol — all logging goes to stderr, always.
function emit(level: LogLevel, message: string, extra?: Record<string, unknown>): void {
  if (ORDER[level] > ORDER[activeLevel]) return;
  // A line written while an HTTP request is in flight carries that
  // request's id, so a call site cannot forget it. Outside one it has none.
  const requestId = currentRequestId();
  const line = {
    ts: new Date().toISOString(),
    level,
    message,
    ...(requestId === undefined ? {} : { requestId }),
    ...extra,
  };
  process.stderr.write(JSON.stringify(line) + "\n");
}

export const log = {
  error: (message: string, extra?: Record<string, unknown>) => emit("error", message, extra),
  warn: (message: string, extra?: Record<string, unknown>) => emit("warn", message, extra),
  info: (message: string, extra?: Record<string, unknown>) => emit("info", message, extra),
  debug: (message: string, extra?: Record<string, unknown>) => emit("debug", message, extra),
};
