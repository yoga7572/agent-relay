import type { ThreadSummary } from "codex-relay/api-schema";

export function concurrentTurnMessage(thread: ThreadSummary | undefined) {
  if (thread?.state !== "running" || thread.activeTurnOrigin !== "external") {
    return undefined;
  }

  return "Another client is running this thread. Review its live output before steering or queueing another message.";
}
