import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import {
  ChatMessageSchema,
  StreamThreadRunEventSchema,
  chatMessageDetailsFromPromptContext,
  promptMarkdownWithSkills,
  type ChatMessage,
  type PromptAttachment,
  type PromptSkill,
  type RuntimeMode,
  type StreamThreadRunEvent,
  type ThreadCollaborationMode,
  type ThreadSummary,
} from "./api-schema.js";
import type { AppServerThread, AppServerTurn, CodexAppServerClient } from "./app-server.js";
import {
  createAppServerRuntimeEventMapper,
  type AppServerRuntimeEventProjectionState,
} from "./app-server-runtime-events.js";
import { isAppServerTurnRunning } from "./app-server-mapping.js";
import { startAppServerTurn } from "./app-server-runs.js";
import { apiError, errorMessage } from "./http-errors.js";
import type { JsonValue } from "./relay-state-store.js";
import {
  RuntimeEventProjector,
  type CanonicalRuntimeEvent,
  type RuntimeEventDraft,
  type RuntimeEventSubscription,
} from "./runtime-event-projector.js";
import { promptWithAttachmentReferences } from "./run-options.js";
import type {
  ThreadCommandAcceptance,
  ThreadCommandSequencer,
} from "./thread-command-sequencer.js";
import {
  appendMessageWithId,
  maybeReplaceDefaultTitle,
  runtimeMetadataFromOptions,
  updateMessage,
  updateThread,
} from "./thread-store.js";

type MaybePromise<T> = T | Promise<T>;

export type ProjectedThreadEventSender = (
  event: StreamThreadRunEvent,
  persisted: CanonicalRuntimeEvent,
) => MaybePromise<void>;

export type ProjectedThreadStreamAttachment = {
  barrierSeq: number;
  completion: Promise<void>;
  close(): void;
  isClosed(): boolean;
};

export type AttachProjectedThreadStreamOptions = {
  afterSeq?: number;
  mapEvent?: ProjectedThreadEventMapper;
  onError?: (error: unknown) => void;
  projector: RuntimeEventProjector;
  runtimeId?: string;
  send: ProjectedThreadEventSender;
  terminalAfterSeq?: number;
  threadId: string;
};

export type ProjectedThreadEventMapper = (
  event: StreamThreadRunEvent,
  persisted: CanonicalRuntimeEvent,
) => MaybePromise<StreamThreadRunEvent | undefined>;

export async function attachProjectedThreadStream(
  options: AttachProjectedThreadStreamOptions,
): Promise<ProjectedThreadStreamAttachment> {
  let closed = false;
  let sawTerminalEvent = false;
  let subscription: RuntimeEventSubscription | undefined;
  const completed = deferred<void>();
  const terminalAfterSeq = options.terminalAfterSeq ?? options.afterSeq ?? 0;
  if (!Number.isSafeInteger(terminalAfterSeq) || terminalAfterSeq < 0) {
    throw new Error("terminalAfterSeq must be a non-negative safe integer.");
  }

  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    subscription?.close();
    completed.resolve();
  };

  subscription = await options.projector.subscribe({
    afterSeq: options.afterSeq,
    onError(error) {
      options.onError?.(error);
      close();
    },
    async onEvent(persisted) {
      const parsed = StreamThreadRunEventSchema.parse(persisted.payload);
      const event = options.mapEvent ? await options.mapEvent(parsed, persisted) : parsed;
      if (!event) {
        return;
      }
      await options.send(event, persisted);
      if (persisted.seq > terminalAfterSeq && isTerminalStreamEvent(event)) {
        sawTerminalEvent = true;
      }
      if (sawTerminalEvent && subscription) {
        close();
      }
    },
    runtimeId: options.runtimeId,
    threadId: options.threadId,
  });

  if (sawTerminalEvent) {
    close();
  }

  return {
    barrierSeq: subscription.barrierSeq,
    close,
    completion: completed.promise,
    isClosed: () => closed,
  };
}

type AppServerRuntimeEventMapper = ReturnType<typeof createAppServerRuntimeEventMapper>;

export type ProjectedRunOptions = {
  approvalPolicy?: string;
  collaborationMode?: ThreadCollaborationMode;
  model?: string;
  reasoningEffort?: string;
  runtimeMode?: RuntimeMode;
  sandboxMode?: string;
  serviceTier?: string;
};

export type RunProjectedAppServerPromptOptions = {
  activeBehavior?: "queue" | "steer";
  afterSeq?: number;
  appServer: CodexAppServerClient;
  attachments?: PromptAttachment[];
  clientUserMessageId?: string;
  commandSequencer?: ThreadCommandSequencer;
  mapClientEvent?: ProjectedThreadEventMapper;
  mapper: AppServerRuntimeEventMapper;
  onClientError?: (error: unknown) => void;
  onPollError?: (error: unknown) => void;
  originClientId?: string;
  pollIntervalMs?: number;
  projector: RuntimeEventProjector;
  prompt: string;
  runOptions?: ProjectedRunOptions;
  send?: ProjectedThreadEventSender;
  skills?: PromptSkill[];
  threadId: string;
  workspacePath: string;
};

export type ProjectedAppServerRunResult = {
  clientAttachment?: ProjectedThreadStreamAttachment;
  completion: Promise<{ thread: ThreadSummary; turnId?: string }>;
  detachClient(): void;
  turnId?: string;
  userMessage: ChatMessage;
};

/**
 * Starts a turn after durable local user/state events are visible. The
 * terminal watcher is independent from the client subscription, so detaching
 * a phone never interrupts or abandons the app-server turn.
 */
export async function runProjectedAppServerPrompt(
  options: RunProjectedAppServerPromptOptions,
): Promise<ProjectedAppServerRunResult> {
  const state = options.mapper.state;
  assertProjectionState(state, options);
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new Error("pollIntervalMs must be positive.");
  }

  const attachments = options.attachments ?? [];
  const skills = options.skills ?? [];
  const runOptions = options.runOptions ?? {};
  const displayPrompt = promptMarkdownWithSkills(
    promptWithAttachmentReferences(options.prompt, attachments),
    skills,
  );
  const localMessageId = options.clientUserMessageId
    ? `user-${shortHash(`${options.threadId}:${options.clientUserMessageId}`)}`
    : `msg-${randomUUID()}`;
  const existingAcceptance =
    options.commandSequencer && options.clientUserMessageId
      ? await options.commandSequencer.getAcceptedCommand(options.clientUserMessageId)
      : undefined;
  if (existingAcceptance) {
    if (existingAcceptance.threadId !== options.threadId) {
      throw new Error(
        `clientUserMessageId ${options.clientUserMessageId} is already bound to thread ${existingAcceptance.threadId}`,
      );
    }
    let clientAttachment: ProjectedThreadStreamAttachment | undefined;
    if (options.send) {
      clientAttachment = await attachProjectedThreadStream({
        afterSeq: options.afterSeq,
        mapEvent: options.mapClientEvent,
        onError: options.onClientError,
        projector: options.projector,
        runtimeId: state.runtimeId,
        send: options.send,
        terminalAfterSeq: options.afterSeq ?? 0,
        threadId: options.threadId,
      });
      clientAttachment.close();
    }
    const currentThread = state.threads.get(options.threadId)!;
    const existingUserMessage =
      state.messagesByThreadId
        .get(options.threadId)
        ?.find((message) => message.id === localMessageId) ??
      ChatMessageSchema.parse({
        content: displayPrompt,
        id: localMessageId,
        role: "user",
        state: "completed",
        threadId: options.threadId,
      });
    return {
      clientAttachment,
      completion: Promise.resolve({
        thread: currentThread,
        turnId: existingAcceptance.turnId,
      }),
      detachClient: () => clientAttachment?.close(),
      turnId: existingAcceptance.turnId,
      userMessage: existingUserMessage,
    };
  }

  const boundarySeq = await options.projector.latestSeq();
  const terminalWatcher = await attachProjectedThreadStream({
    afterSeq: boundarySeq,
    projector: options.projector,
    runtimeId: state.runtimeId,
    send: () => undefined,
    threadId: options.threadId,
  });

  const userMessage = upsertLocalUserMessage(state, options.threadId, localMessageId, {
    content: displayPrompt,
    details: chatMessageDetailsFromPromptContext({ attachments }),
    role: "user",
  });
  const thread = updateThread(state.threads, state.messagesByThreadId, options.threadId, {
    activeTurnOrigin: "relay",
    lastError: undefined,
    lastPrompt: displayPrompt,
    state: "running",
    title: maybeReplaceDefaultTitle(state.threads.get(options.threadId)?.title, displayPrompt),
    ...runtimeMetadataFromOptions(runOptions),
  });
  options.mapper.registerLocalUserMessage(options.threadId, {
    content: displayPrompt,
    id: userMessage.id,
  });
  await publishDrafts(options.projector, [
    localRuntimeEventDraft(state, options, "user", {
      type: "thread.message.created",
      message: userMessage,
      thread,
    }),
    localRuntimeEventDraft(state, options, "state", {
      type: "thread.state.changed",
      thread,
    }),
  ]);

  let clientAttachment: ProjectedThreadStreamAttachment | undefined;
  if (options.send) {
    try {
      clientAttachment = await attachProjectedThreadStream({
        afterSeq: options.afterSeq ?? boundarySeq,
        mapEvent: options.mapClientEvent,
        onError: options.onClientError,
        projector: options.projector,
        runtimeId: state.runtimeId,
        send: options.send,
        terminalAfterSeq: boundarySeq,
        threadId: options.threadId,
      });
    } catch (error) {
      options.onClientError?.(error);
    }
  }

  let turn: AppServerTurn | undefined;
  let startError: unknown;
  try {
    const commandPayload = toJsonValue({
      attachments,
      prompt: options.prompt,
      skills,
      workspacePath: options.workspacePath,
      ...runOptions,
    });
    const acceptance =
      options.commandSequencer && options.clientUserMessageId
        ? await options.commandSequencer.acceptCommand({
            activeBehavior: options.activeBehavior,
            clientUserMessageId: options.clientUserMessageId,
            originClientId: options.originClientId,
            payload: commandPayload,
            runtimeId: state.runtimeId,
            threadId: options.threadId,
          })
        : undefined;
    if (acceptance?.acceptedAs === "read_only") {
      await publishProjectedReadOnlyError(options, acceptance);
    } else if (acceptance?.acceptedAs === "queued") {
      await publishProjectedQueueStatus(options, acceptance, localMessageId);
      terminalWatcher.close();
      clientAttachment?.close();
    } else if (acceptance?.acceptedAs === "steering") {
      // The current app-server turn remains authoritative; the terminal
      // watcher already follows it independently from the client transport.
    } else {
      turn = acceptance
        ? turnFromAcceptance(acceptance)
        : await startAppServerTurn(options.appServer, options.threadId, {
            attachments,
            id: options.clientUserMessageId ?? randomUUID(),
            prompt: options.prompt,
            runOptions,
            skills,
            workspacePath: options.workspacePath,
          });
      if (!turn) {
        throw new Error("The accepted command did not return its app-server turn.");
      }
      await publishDrafts(
        options.projector,
        options.mapper.projectTurnSnapshot(options.threadId, turn),
      );
    }
  } catch (error) {
    startError = error;
    await publishProjectedRunError(options, error, localMessageId);
  }

  const turnId = turn?.id;
  const completion = completeProjectedRun({
    ...options,
    pollIntervalMs,
    startError,
    terminalWatcher,
    turn,
  });

  return {
    clientAttachment,
    completion,
    detachClient: () => clientAttachment?.close(),
    turnId,
    userMessage,
  };
}

async function publishProjectedQueueStatus(
  options: RunProjectedAppServerPromptOptions,
  acceptance: ThreadCommandAcceptance,
  localMessageId: string,
) {
  const state = options.mapper.state;
  const messageId = `queue-${shortHash(`${localMessageId}:${acceptance.inputId}`)}`;
  const message = upsertLocalUserMessage(state, options.threadId, messageId, {
    content: "Queued after the active Codex turn.",
    role: "status",
    state: "completed",
  });
  const thread = updateThread(state.threads, state.messagesByThreadId, options.threadId, {
    state: "running",
  });
  await publishDrafts(options.projector, [
    localRuntimeEventDraft(state, options, `queued:${acceptance.inputId}`, {
      type: "thread.message.created",
      message,
      thread,
    }),
  ]);
}

async function publishProjectedReadOnlyError(
  options: RunProjectedAppServerPromptOptions,
  acceptance: ThreadCommandAcceptance,
) {
  const state = options.mapper.state;
  const thread = state.threads.get(options.threadId);
  const reason =
    acceptance.result &&
    typeof acceptance.result === "object" &&
    !Array.isArray(acceptance.result) &&
    typeof acceptance.result.reason === "string"
      ? acceptance.result.reason
      : "This Desktop task is read-only until Desktop Sync Canary is verified.";
  await publishDrafts(options.projector, [
    localRuntimeEventDraft(state, options, `read-only:${acceptance.inputId}`, {
      type: "thread.error",
      error: apiError("desktop_thread_read_only", reason).error,
      thread,
    }),
  ]);
}

function turnFromAcceptance(acceptance: ThreadCommandAcceptance) {
  if (
    !acceptance.result ||
    typeof acceptance.result !== "object" ||
    Array.isArray(acceptance.result)
  ) {
    return undefined;
  }
  const turn = acceptance.result.turn;
  return turn && typeof turn === "object" && !Array.isArray(turn)
    ? (turn as unknown as AppServerTurn)
    : undefined;
}

async function completeProjectedRun(
  options: RunProjectedAppServerPromptOptions & {
    pollIntervalMs: number;
    startError?: unknown;
    terminalWatcher: ProjectedThreadStreamAttachment;
    turn?: AppServerTurn;
  },
) {
  try {
    if (!options.startError && options.turn && isAppServerTurnRunning(options.turn)) {
      await pollProjectedTurnUntilTerminal(options, options.turn.id);
    }
    await options.terminalWatcher.completion;
    const thread = options.mapper.state.threads.get(options.threadId);
    if (!thread) {
      throw new Error(`Unknown thread after projected turn: ${options.threadId}`);
    }
    return { thread, turnId: options.turn?.id };
  } finally {
    options.terminalWatcher.close();
  }
}

async function pollProjectedTurnUntilTerminal(
  options: RunProjectedAppServerPromptOptions & {
    pollIntervalMs: number;
    terminalWatcher: ProjectedThreadStreamAttachment;
  },
  turnId: string,
) {
  while (!options.terminalWatcher.isClosed()) {
    const terminalBeforePoll = await Promise.race([
      options.terminalWatcher.completion.then(() => true),
      delay(options.pollIntervalMs).then(() => false),
    ]);
    if (terminalBeforePoll) {
      return;
    }

    try {
      const thread = await options.appServer.readThread(options.threadId, { includeTurns: true });
      const turn = currentTurnSnapshot(thread, turnId);
      if (!turn) {
        continue;
      }
      await publishDrafts(
        options.projector,
        options.mapper.projectTurnSnapshot(options.threadId, turn),
      );
    } catch (error) {
      options.onPollError?.(error);
    }
  }
}

function currentTurnSnapshot(thread: AppServerThread, turnId: string) {
  return thread.turns?.find((turn) => turn.id === turnId);
}

async function publishProjectedRunError(
  options: RunProjectedAppServerPromptOptions,
  error: unknown,
  localMessageId: string,
) {
  const state = options.mapper.state;
  const messageText = errorMessage(error);
  const messageId = `run-error-${shortHash(`${localMessageId}:${messageText}`)}`;
  const message = upsertLocalUserMessage(state, options.threadId, messageId, {
    content: messageText,
    role: "error",
    state: "failed",
  });
  state.activeTurnIdsByThreadId.delete(options.threadId);
  state.localUserMessagesByThreadId.delete(options.threadId);
  const thread = updateThread(state.threads, state.messagesByThreadId, options.threadId, {
    lastError: messageText,
    state: "failed",
  });
  const errorBody = apiError("codex_run_failed", messageText).error;
  await publishDrafts(options.projector, [
    localRuntimeEventDraft(state, options, `error-message:${messageId}`, {
      type: "thread.message.created",
      message,
      thread,
    }),
    localRuntimeEventDraft(state, options, "error-state", {
      type: "thread.state.changed",
      thread,
    }),
    localRuntimeEventDraft(state, options, "error", {
      type: "thread.error",
      error: errorBody,
      thread,
    }),
  ]);
}

function localRuntimeEventDraft(
  state: AppServerRuntimeEventProjectionState,
  options: Pick<
    RunProjectedAppServerPromptOptions,
    "clientUserMessageId" | "originClientId" | "threadId"
  >,
  suffix: string,
  event: StreamThreadRunEvent,
): RuntimeEventDraft {
  const parsed = StreamThreadRunEventSchema.parse(event);
  const commandId = options.clientUserMessageId ?? shortHash(stableStringify(parsed));
  return {
    eventId: `relay-local:${shortHash(state.runtimeId)}:${options.threadId}:${commandId}:${suffix}`,
    originClientId: options.originClientId,
    payload: toJsonValue(parsed),
    runtimeId: state.runtimeId,
    threadId: options.threadId,
    type: parsed.type,
  };
}

async function publishDrafts(projector: RuntimeEventProjector, drafts: RuntimeEventDraft[]) {
  const persisted: CanonicalRuntimeEvent[] = [];
  for (const draft of drafts) {
    persisted.push(await projector.publish(draft));
  }
  return persisted;
}

function upsertLocalUserMessage(
  state: AppServerRuntimeEventProjectionState,
  threadId: string,
  messageId: string,
  input: Parameters<typeof appendMessageWithId>[3],
) {
  if (state.messagesByThreadId.get(threadId)?.some((message) => message.id === messageId)) {
    return updateMessage(state.messagesByThreadId, threadId, messageId, input);
  }
  return appendMessageWithId(state.messagesByThreadId, threadId, messageId, input);
}

function isTerminalStreamEvent(event: StreamThreadRunEvent) {
  return (
    event.type === "thread.error" ||
    (event.type === "thread.state.changed" && event.thread.state === "completed")
  );
}

function assertProjectionState(
  state: AppServerRuntimeEventProjectionState,
  options: Pick<RunProjectedAppServerPromptOptions, "appServer" | "threadId">,
) {
  if (state.appServer !== options.appServer) {
    throw new Error("Projected runner and event mapper must use the same app-server client.");
  }
  if (!state.threads.has(options.threadId)) {
    throw new Error(`Unknown thread: ${options.threadId}`);
  }
}

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function stableStringify(value: unknown) {
  return JSON.stringify(value);
}

function shortHash(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 20);
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}
