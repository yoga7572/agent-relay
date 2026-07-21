import type { ChatMessage } from "codex-relay/api-schema";

const RUNNING_COMMAND_STATUSES = new Set(["inprogress", "running", "started"]);

export function runningTurnStartedAt(messages: readonly ChatMessage[]) {
  const userMessage = [...messages].reverse().find((message) => message.role === "user");
  const fallback =
    [...messages].reverse().find((message) => message.state === "streaming") ?? messages.at(-1);
  return userMessage?.createdAt ?? fallback?.createdAt;
}

export function formatRunningElapsed(startedAt: string | undefined, now = Date.now()) {
  const startedAtMs = startedAt ? Date.parse(startedAt) : Number.NaN;
  if (!Number.isFinite(startedAtMs)) {
    return "Working…";
  }
  const elapsedSeconds = Math.max(0, Math.floor((now - startedAtMs) / 1000));
  if (elapsedSeconds < 60) {
    return `Working ${elapsedSeconds}s`;
  }
  const elapsedMinutes = Math.floor(elapsedSeconds / 60);
  if (elapsedMinutes < 60) {
    return `Working ${elapsedMinutes}m`;
  }
  const elapsedHours = Math.floor(elapsedMinutes / 60);
  return `Working ${elapsedHours}h ${elapsedMinutes % 60}m`;
}

export function isRunningCommandMessage(message: ChatMessage) {
  if (message.kind !== "commandExecution") {
    return false;
  }
  if (message.state === "streaming") {
    return true;
  }
  const status = message.details?.status;
  return (
    typeof status === "string" &&
    RUNNING_COMMAND_STATUSES.has(status.toLowerCase().replace(/[^a-z0-9]/g, ""))
  );
}
