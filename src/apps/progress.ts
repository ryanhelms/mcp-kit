/* extra.reportProgress for a view's run.
 *
 * A caller that wants progress sends `_meta.progressToken` on its tools/call;
 * a host that does may draw each
 * `notifications/progress` naming that token as the frame's status line and
 * determinate bar. The SDK hands a tool handler the request's `_meta` and a
 * `sendNotification` that keeps the notification on that request's stream.
 * This turns the two into one call a run can make without knowing either.
 *
 * Progress is a courtesy and the result is the answer, so nothing here can
 * fail a tool: no token is a no-op, a step that is not a number is dropped, a
 * send that throws or rejects is logged once and the rest of the call's steps
 * are dropped (the stream they would travel on is gone). A total is sent only
 * when the run gives one; the kit never works one out.
 */
import type { ServerNotification } from "@modelcontextprotocol/sdk/types.js";
import { log } from "../util/logger.js";
import type { ViewProgressReport, ViewRequestMeta } from "./types.js";

/** What the reporter reads from the SDK's request-handler extra. */
export interface ProgressSource {
  _meta?: ViewRequestMeta | undefined;
  sendNotification?: ((notification: ServerNotification) => Promise<void>) | undefined;
}

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** The `reportProgress` for one call of `tool`. */
export function progressReporter(
  tool: string,
  source: ProgressSource,
): (step: ViewProgressReport) => Promise<void> {
  const token = source._meta?.progressToken;
  const send = source.sendNotification;
  if ((typeof token !== "string" && !finite(token)) || typeof send !== "function") {
    return async () => {};
  }
  let failed = false;
  return async (step) => {
    if (failed) return;
    try {
      const { done, total, message } = step ?? ({} as Partial<ViewProgressReport>);
      if (!finite(done)) {
        log.warn("progress step dropped: done is not a finite number", { tool });
        return;
      }
      await send({
        method: "notifications/progress",
        params: {
          progressToken: token,
          progress: done,
          ...(finite(total) ? { total } : {}),
          ...(typeof message === "string" ? { message } : {}),
        },
      });
    } catch (err) {
      failed = true;
      log.warn("progress notification failed; the call's later steps are dropped", {
        tool,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}
