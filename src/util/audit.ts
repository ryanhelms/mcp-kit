import { appendFileSync, chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { McpKitError } from "./errors.js";
import { log } from "./logger.js";
import { currentRequestId } from "./requestContext.js";

/** Every write tool logs this BEFORE executing. */
export interface AuditEntry {
  timestamp: string;
  tool: string;
  projectId: string;
  actor: string;
  params: Record<string, unknown>;
  /**
   * The HTTP request that made the write. fileAuditWriter stamps it
   * from the request context; callers do not pass it.
   */
  requestId?: string;
}

export type AuditWriter = (entry: AuditEntry) => void;

/** Options for {@link fileAuditWriter}. */
export interface FileAuditWriterOptions {
  /**
   * Leave `params` out of every line. Default false: params are written, as
   * before. For a server whose tool arguments carry personal data (message
   * bodies, recipients) that the audit trail must not hold.
   */
  omitParams?: boolean;
}

/**
 * Appends JSON lines to `<appDir>/audit.log`. The app dir is the server's own
 * (`~/.acme-mcp`, …) — the kit never picks one.
 */
export function fileAuditWriter(appDir: string, options: FileAuditWriterOptions = {}): AuditWriter {
  return (entry) => {
    const path = join(appDir, "audit.log");
    try {
      mkdirSync(appDir, { recursive: true, mode: 0o700 });
      const requestId = entry.requestId ?? currentRequestId();
      const kept: Partial<AuditEntry> = { ...entry };
      if (options.omitParams === true) delete kept.params;
      const line = requestId === undefined ? kept : { ...kept, requestId };
      appendFileSync(path, JSON.stringify(line) + "\n", { mode: 0o600 });
      // `mode` above applies only when the file is CREATED, so a log that
      // already exists keeps whatever permissions it had. Windows has no POSIX
      // mode bits — skip there rather than pretending the call means anything.
      if (process.platform !== "win32") chmodSync(path, 0o600);
    } catch (err) {
      log.error("audit log write failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      // The write must be logged BEFORE it executes. If we cannot log it, we
      // must not execute it — an unauditable write is worse than a refused
      // one. Callers audit first, so throwing here aborts the mutation.
      throw new McpKitError(
        "Refusing to execute a write: the audit log could not be written.",
        `Check that ${appDir} is writable, then retry.`,
      );
    }
  };
}
