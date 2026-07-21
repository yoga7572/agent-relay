import type { ThreadSummary } from "codex-relay/api-schema";

export function concurrentTurnMessage(thread: ThreadSummary | undefined) {
  if (thread?.state !== "running" || thread.activeTurnOrigin !== "external") {
    return undefined;
  }

  return "Another client is running this thread. Live output is mirrored here and new input is queued. A separately launched Codex App window may need to reopen the task to see phone turns.";
}
