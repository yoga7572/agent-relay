import {
  StreamThreadRunEventSchema,
  type QueuedThreadInput,
  type StreamThreadRunEvent,
  type ThreadState,
} from "codex-relay/api-schema";

export type DecodeStreamPayload = (payload: unknown) => unknown;

export type ThreadRunStreamHandlers = {
  onEvent: (event: StreamThreadRunEvent) => void;
  onError: (error: Error) => void;
};

export type HandleThreadRunStreamEventOptions = {
  fallbackThreadId: string;
  applyEvent: (event: StreamThreadRunEvent) => void;
  onPreviewTarget?: (
    threadId: string,
    target: Extract<StreamThreadRunEvent, { type: "thread.preview_target.detected" }>["target"],
  ) => void;
  onReplayGap?: (threadId: string, message: string) => void;
  onTerminal?: (threadId: string, event: StreamThreadRunEvent) => void;
};

export type RecoverThreadEventReplayGapOptions = {
  fetchSnapshotAndReseed: () => Promise<ThreadState | undefined>;
  isActiveThread: () => boolean;
  reconnect: () => void;
  resetCursor: () => void;
};

export type CompleteThreadRunSessionOptions = {
  clearQueuedPrompts: (threadId: string) => void;
  closeStream?: () => void;
  onSuccessfulCompletion?: () => void;
  refreshUsageStatus: (threadId: string) => void | Promise<void>;
  setQueuedInputs: (threadId: string, inputs: QueuedThreadInput[]) => void;
  setRunning: (isRunning: boolean) => void;
  terminalEvent?: StreamThreadRunEvent;
  threadId: string;
};

export const threadRunStreamEventTypes: StreamThreadRunEvent["type"][] = [
  "thread.message.created",
  "thread.message.delta",
  "thread.message.completed",
  "thread.state.changed",
  "thread.goal.updated",
  "thread.error",
  "thread.preview_target.detected",
  "thread.input_request.created",
  "thread.input_request.resolved",
];

export function createThreadRunSseDispatcher(
  handlers: ThreadRunStreamHandlers,
  decodePayload: DecodeStreamPayload = identityPayload,
) {
  let pendingChunk = "";
  let closed = false;

  return {
    push(text: string) {
      if (closed) {
        return false;
      }
      pendingChunk += text;
      const parts = pendingChunk.split(/\r?\n\r?\n/);
      pendingChunk = parts.pop() ?? "";
      for (const part of parts) {
        if (!dispatchThreadRunSseChunk(part, handlers, decodePayload)) {
          closed = true;
          return false;
        }
      }
      return true;
    },
    flush() {
      if (closed) {
        return false;
      }
      if (
        pendingChunk.trim() &&
        !dispatchThreadRunSseChunk(pendingChunk, handlers, decodePayload)
      ) {
        closed = true;
        return false;
      }
      pendingChunk = "";
      return true;
    },
  };
}

export function parseThreadRunStreamPayload(
  data: string,
  decodePayload: DecodeStreamPayload = identityPayload,
) {
  try {
    const parsed = StreamThreadRunEventSchema.safeParse(decodePayload(JSON.parse(data)));
    if (parsed.success) {
      return parsed.data;
    }
  } catch {}

  throw new Error("Agent Relay server returned an invalid stream event.");
}

export function dispatchThreadRunSseChunk(
  chunk: string,
  handlers: ThreadRunStreamHandlers,
  decodePayload: DecodeStreamPayload = identityPayload,
) {
  const data = chunk
    .split(/\r?\n/)
    .reduce<string[]>((lines, line) => {
      if (line.startsWith("data:")) {
        lines.push(line.slice("data:".length).trimStart());
      }
      return lines;
    }, [])
    .join("\n");
  if (!data) {
    return true;
  }

  try {
    handlers.onEvent(parseThreadRunStreamPayload(data, decodePayload));
    return true;
  } catch (error) {
    handlers.onError(error instanceof Error ? error : new Error(String(error)));
    return false;
  }
}

export function isTerminalThreadRunEvent(event: StreamThreadRunEvent) {
  if (event.type === "thread.error") {
    return true;
  }
  return event.type === "thread.state.changed" && event.thread.state !== "running";
}

export function isSuccessfulThreadRunTerminalEvent(event: StreamThreadRunEvent) {
  return event.type === "thread.state.changed" && event.thread.state === "completed";
}

export function handleThreadRunStreamEvent(
  event: StreamThreadRunEvent,
  options: HandleThreadRunStreamEventOptions,
) {
  if (isThreadEventReplayGap(event)) {
    options.onReplayGap?.(options.fallbackThreadId, event.error.message);
    return;
  }
  if (event.type === "thread.preview_target.detected") {
    options.onPreviewTarget?.(event.threadId, event.target);
  }
  options.applyEvent(event);
  if (isTerminalThreadRunEvent(event)) {
    const terminalThreadId =
      "thread" in event && event.thread ? event.thread.id : options.fallbackThreadId;
    options.onTerminal?.(terminalThreadId, event);
  }
}

export function isThreadEventReplayGap(
  event: StreamThreadRunEvent,
): event is Extract<StreamThreadRunEvent, { type: "thread.error" }> {
  return event.type === "thread.error" && event.error.code === "event_replay_gap";
}

export async function recoverThreadEventReplayGap(options: RecoverThreadEventReplayGapOptions) {
  options.resetCursor();
  const state = await options.fetchSnapshotAndReseed();
  if (state === "running" && options.isActiveThread()) {
    options.reconnect();
    return "reconnected" as const;
  }
  return state ? ("snapshot_refreshed" as const) : ("failed" as const);
}

export function completeThreadRunSession(options: CompleteThreadRunSessionOptions) {
  options.setRunning(false);
  options.clearQueuedPrompts(options.threadId);
  options.setQueuedInputs(options.threadId, []);
  if (options.terminalEvent && isSuccessfulThreadRunTerminalEvent(options.terminalEvent)) {
    options.onSuccessfulCompletion?.();
  }
  void Promise.resolve(options.refreshUsageStatus(options.threadId)).catch(() => undefined);
}

function identityPayload(payload: unknown) {
  return payload;
}
