import {
  StreamThreadRunEventSchema,
  type QueuedThreadInput,
  type StreamThreadRunEvent,
  type ThreadSummary,
  type ThreadState,
} from "codex-relay/api-schema";

export type DecodeStreamPayload = (payload: unknown) => unknown;

export const threadSyncBarrierTimeoutMs = 15_000;
export const passiveThreadStreamReconnectDelayMs = 2_000;
export const threadSyncProtocolRetryDelayMs = 5_000;
export const threadSyncProtocolFailureLimit = 2;
export const threadSyncSnapshotBufferByteLimit = 1024 * 1024;

type ThreadSyncBarrierWatchdogOptions = {
  cancelTimeout?: (handle: unknown) => void;
  scheduleTimeout?: (callback: () => void, timeoutMs: number) => unknown;
};

export type BufferedThreadRunStreamEvent = {
  event: StreamThreadRunEvent;
  eventId?: string;
  runtimeId?: string;
  seq?: number;
};

export type ThreadSyncRecoveryDecision = {
  protocolFailures: number;
  retry: "delayed" | "immediate";
};

export type MobileThreadStreamMode = "mirror" | "run";

export function mobileThreadStreamMode(
  thread: ThreadSummary | undefined,
  options: {
    listSource?: "app-server" | "memory";
    provider?: ThreadSummary["provider"];
  } = {},
): MobileThreadStreamMode | undefined {
  if (!thread) {
    return undefined;
  }
  const provider = options.provider ?? thread.provider ?? "codex";
  if (provider === "cursor" || provider === "claude") {
    return "mirror";
  }
  if (provider !== "codex") {
    return undefined;
  }
  const isLiveAppServerThread =
    options.listSource === "app-server" && thread.liveSyncStatus === "live";
  if (
    thread.state === "running" &&
    (thread.runtimeOwner === "relay" ||
      (thread.source === "app" && !thread.runtimeOwner) ||
      isLiveAppServerThread)
  ) {
    return "run";
  }
  if (isLiveAppServerThread) {
    return "mirror";
  }
  return undefined;
}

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
  "thread.sync.attached",
  "thread.message.completed",
  "thread.state.changed",
  "thread.goal.updated",
  "thread.error",
  "thread.preview_target.detected",
  "thread.input_request.created",
  "thread.input_request.resolved",
];

export function startThreadSyncBarrierWatchdog(
  onTimeout: () => void,
  options: ThreadSyncBarrierWatchdogOptions = {},
) {
  return startOneShotTimer(onTimeout, threadSyncBarrierTimeoutMs, options);
}

export function startThreadSyncProtocolRetry(
  onRetry: () => void,
  options: ThreadSyncBarrierWatchdogOptions = {},
) {
  return startOneShotTimer(onRetry, threadSyncProtocolRetryDelayMs, options);
}

export function startPassiveThreadStreamReconnect(
  onReconnect: () => void,
  options: ThreadSyncBarrierWatchdogOptions = {},
) {
  return startOneShotTimer(onReconnect, passiveThreadStreamReconnectDelayMs, options);
}

export function threadSyncRecoveryAfterFailure(
  currentProtocolFailures: number,
  kind: "protocol" | "transport",
): ThreadSyncRecoveryDecision {
  if (kind === "transport") {
    return { protocolFailures: 0, retry: "immediate" };
  }
  const protocolFailures = currentProtocolFailures + 1;
  if (protocolFailures >= threadSyncProtocolFailureLimit) {
    return { protocolFailures: 0, retry: "delayed" };
  }
  return { protocolFailures, retry: "immediate" };
}

function startOneShotTimer(
  callback: () => void,
  timeoutMs: number,
  options: ThreadSyncBarrierWatchdogOptions,
) {
  const scheduleTimeout =
    options.scheduleTimeout ??
    ((callback: () => void, timeoutMs: number) => setTimeout(callback, timeoutMs));
  const cancelTimeout =
    options.cancelTimeout ??
    ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let active = true;
  const handle = scheduleTimeout(() => {
    if (!active) {
      return;
    }
    active = false;
    callback();
  }, timeoutMs);

  return () => {
    if (!active) {
      return;
    }
    active = false;
    cancelTimeout(handle);
  };
}

export function threadSyncEventBeforeAttachmentError(event: StreamThreadRunEvent) {
  if (event.type === "thread.sync.attached") {
    return undefined;
  }
  return event.type === "thread.error"
    ? event.error.message
    : "Agent Relay sent a stream event before the attachment barrier.";
}

export function nextThreadSyncSnapshotBufferSize(
  currentBytes: number,
  entry: BufferedThreadRunStreamEvent,
  byteLimit = threadSyncSnapshotBufferByteLimit,
) {
  const eventBytes = utf8ByteLength(JSON.stringify(entry));
  const nextBytes = currentBytes + eventBytes;
  return {
    accepted: nextBytes <= byteLimit,
    eventBytes,
    nextBytes,
  };
}

export function eventsAfterThreadSnapshot(
  buffered: readonly BufferedThreadRunStreamEvent[],
  snapshot: { barrierSeq: number; runtimeId: string; snapshotSeq: number },
): { events: BufferedThreadRunStreamEvent[]; ok: true } | { message: string; ok: false } {
  if (snapshot.snapshotSeq < snapshot.barrierSeq) {
    return { message: "Snapshot does not cover the attached stream barrier.", ok: false };
  }
  for (const entry of buffered) {
    if (entry.seq === undefined || entry.runtimeId !== snapshot.runtimeId) {
      return { message: "Buffered event is missing the attached stream cursor.", ok: false };
    }
  }
  return {
    events: [...buffered]
      .sort((left, right) => left.seq! - right.seq!)
      .filter((entry) => entry.seq! > snapshot.snapshotSeq),
    ok: true,
  };
}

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

function utf8ByteLength(value: string) {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit <= 0x7f) {
      bytes += 1;
    } else if (codeUnit <= 0x7ff) {
      bytes += 2;
    } else if (
      codeUnit >= 0xd800 &&
      codeUnit <= 0xdbff &&
      index + 1 < value.length &&
      value.charCodeAt(index + 1) >= 0xdc00 &&
      value.charCodeAt(index + 1) <= 0xdfff
    ) {
      bytes += 4;
      index += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}
