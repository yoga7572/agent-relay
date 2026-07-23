import { createHash } from "node:crypto";

import {
  StreamThreadRunEventSchema,
  ThreadSummarySchema,
  type ChatMessage,
  type StreamThreadRunEvent,
  type ThreadSummary,
} from "./api-schema.js";
import type {
  AppServerNotification,
  AppServerRequest,
  AppServerThreadItem,
  AppServerTurn,
  CodexAppServerClient,
} from "./app-server.js";
import {
  appServerThreadSettingsMetadata,
  appServerThreadGoalFromParams,
  isAppServerTurnRunning,
  isApprovalServerRequest,
  mapAppServerMessages,
  mapAppServerThread,
  mapAppServerThreadGoal,
  mapAppServerThreadState,
  planContentFromRecord,
  planDetailsFromRecord,
} from "./app-server-mapping.js";
import {
  approvalMessageFromRequest,
  pendingInputRequestFromApproval,
  recordParams,
  terminalTurnState,
  turnErrorMessage,
  turnIdFromParams,
  type PendingApproval,
} from "./app-server-runs.js";
import { apiError } from "./http-errors.js";
import { largeTextPreview, summarizeFileChanges } from "./message-content.js";
import type { JsonValue } from "./relay-state-store.js";
import type { RuntimeEventDraft } from "./runtime-event-projector.js";
import {
  appendMessageWithId,
  rememberThreadGoal,
  replaceDuplicateInitialUserMessage,
  updateMessage,
  updateThread,
  upsertAppServerItemMessage,
} from "./thread-store.js";
import {
  fileChangePatch,
  firstNumber,
  firstString,
  normalizeFileChanges,
} from "./workspace-ops.js";

const maxRememberedSourceEvents = 20_000;

type ThreadProjectionTracking = {
  activeTurnId?: string;
  assistantMessageId?: string;
  commandOutputByItemId: Map<string, string>;
  deltaOrdinalsByItemId: Map<string, number>;
  finalizedTurnIds: Set<string>;
  lastTurnId?: string;
  observedInputRequest: boolean;
  producedTurnOutput: boolean;
  reasoningPartsByItemId: Map<string, Map<string, string>>;
  settingsRevision: number;
};

type RegisteredLocalUserMessage = {
  canonicalItemId?: string;
  content: string;
  id: string;
};

type AppServerReasoningItem = Extract<AppServerThreadItem, { type: "reasoning" }>;

export type AppServerRuntimeEventProjectionState = {
  activeTurnIdsByThreadId: Map<string, string>;
  appServer: CodexAppServerClient;
  localUserMessagesByThreadId: Map<string, RegisteredLocalUserMessage>;
  messagesByThreadId: Map<string, ChatMessage[]>;
  pendingApprovals: Map<string, PendingApproval>;
  rejectUnsupportedRequests: boolean;
  rememberedSourceEventIds: Map<string, string>;
  runtimeId: string;
  threads: Map<string, ThreadSummary>;
  trackingByThreadId: Map<string, ThreadProjectionTracking>;
  invalidatedThreadIds: Set<string>;
};

export type CreateAppServerRuntimeEventProjectionStateOptions = {
  activeTurnIdsByThreadId?: Map<string, string>;
  appServer: CodexAppServerClient;
  messagesByThreadId?: Map<string, ChatMessage[]>;
  pendingApprovals?: Map<string, PendingApproval>;
  rejectUnsupportedRequests?: boolean;
  runtimeId: string;
  threads?: Map<string, ThreadSummary>;
};

export function createAppServerRuntimeEventProjectionState(
  options: CreateAppServerRuntimeEventProjectionStateOptions,
): AppServerRuntimeEventProjectionState {
  if (!options.runtimeId.trim()) {
    throw new Error("runtimeId must not be empty.");
  }
  return {
    activeTurnIdsByThreadId: options.activeTurnIdsByThreadId ?? new Map(),
    appServer: options.appServer,
    localUserMessagesByThreadId: new Map(),
    messagesByThreadId: options.messagesByThreadId ?? new Map(),
    pendingApprovals: options.pendingApprovals ?? new Map(),
    rejectUnsupportedRequests: options.rejectUnsupportedRequests ?? false,
    rememberedSourceEventIds: new Map(),
    runtimeId: options.runtimeId,
    threads: options.threads ?? new Map(),
    trackingByThreadId: new Map(),
    invalidatedThreadIds: new Set(),
  };
}

export function createAppServerRuntimeEventMapper(state: AppServerRuntimeEventProjectionState) {
  return {
    state,
    invalidateThread: (threadId: string) => invalidateProjectionThread(state, threadId),
    projectNotification: (notification: AppServerNotification) => {
      assertProjectionThreadReady(state, eventThreadId(notification.params));
      return projectAppServerNotification(state, notification);
    },
    projectRequest: (request: AppServerRequest) => {
      assertProjectionThreadReady(state, eventThreadId(request.params));
      return projectAppServerRequest(state, request);
    },
    projectTurnSnapshot: (threadId: string, turn: AppServerTurn) => {
      assertProjectionThreadReady(state, threadId);
      return projectTurnSnapshot(state, threadId, turn);
    },
    registerLocalUserMessage: (threadId: string, message: { content: string; id: string }) =>
      registerLocalUserMessage(state, threadId, message),
    reseedThread: (threadId: string) => reseedProjectionThread(state, threadId),
  };
}

export function invalidateProjectionThread(
  state: AppServerRuntimeEventProjectionState,
  threadId: string,
) {
  if (!threadId.trim()) {
    return;
  }
  state.invalidatedThreadIds.add(threadId);
  state.activeTurnIdsByThreadId.delete(threadId);
  state.localUserMessagesByThreadId.delete(threadId);
  state.trackingByThreadId.delete(threadId);
  for (const [approvalId, approval] of state.pendingApprovals) {
    if (approval.threadId === threadId) {
      state.pendingApprovals.delete(approvalId);
    }
  }
  for (const [eventId, rememberedThreadId] of state.rememberedSourceEventIds) {
    if (rememberedThreadId === threadId) {
      state.rememberedSourceEventIds.delete(eventId);
    }
  }
}

export async function reseedProjectionThread(
  state: AppServerRuntimeEventProjectionState,
  threadId: string,
) {
  if (!threadId.trim()) {
    throw new Error("threadId must not be empty.");
  }
  const thread = await state.appServer.readThread(threadId, { includeTurns: true });
  if (thread.id !== threadId) {
    throw new Error(`App-server returned thread ${thread.id} while reseeding ${threadId}.`);
  }

  const previous = state.threads.get(threadId);
  const messages = mapAppServerMessages(thread);
  const runningTurn = [...(thread.turns ?? [])]
    .reverse()
    .find((turn) => isAppServerTurnRunning(turn));
  const runningTurnId = runningTurn?.id;
  const seededMessages = messages.map((message) =>
    runningTurnId && message.turnId === runningTurnId && message.role !== "user"
      ? { ...message, state: "streaming" as const }
      : message,
  );
  state.messagesByThreadId.set(threadId, seededMessages);
  state.threads.set(
    threadId,
    ThreadSummarySchema.parse({
      ...previous,
      ...mapAppServerThread(thread, seededMessages.length),
      runtimeId: state.runtimeId,
    }),
  );
  if (runningTurnId) {
    state.activeTurnIdsByThreadId.set(threadId, runningTurnId);
  } else {
    state.activeTurnIdsByThreadId.delete(threadId);
  }
  state.trackingByThreadId.delete(threadId);
  state.invalidatedThreadIds.delete(threadId);
}

export function registerLocalUserMessage(
  state: AppServerRuntimeEventProjectionState,
  threadId: string,
  message: { content: string; id: string },
) {
  if (!threadId.trim() || !message.id.trim() || !message.content.trim()) {
    throw new Error("Local user message registration requires threadId, id, and content.");
  }
  state.localUserMessagesByThreadId.set(threadId, message);
}

export function projectAppServerNotification(
  state: AppServerRuntimeEventProjectionState,
  notification: AppServerNotification,
): RuntimeEventDraft[] {
  const params = recordParams(notification);
  const threadId = firstString(params, ["threadId", "conversationId"]);
  if (!threadId) {
    return [];
  }
  const tracking = threadTracking(state, threadId);
  const turnId =
    firstString(params, ["turnId"]) ?? turnIdFromParams(params) ?? tracking.activeTurnId;
  const canonicalMethod = canonicalNotificationMethod(notification.method);
  const identityParams = isTextDeltaNotification(notification.method)
    ? deltaIdentityParams(state, params, threadId, tracking)
    : notification.method === "thread/settings/updated"
      ? settingsIdentityParams(params, tracking)
      : canonicalMethod === "turn-terminal"
        ? {
            ...params,
            relayTerminalError: turnErrorMessage(params),
            relayTerminalState: terminalTurnState(notification.method, params),
          }
        : params;
  const sourceEventId = buildSourceEventId(state, {
    itemId: notificationItemId(notification.method, params),
    method: canonicalMethod,
    params: identityParams,
    threadId,
    turnId,
  });
  if (
    shouldRememberNotification(notification.method) &&
    !rememberSourceEvent(state, sourceEventId, threadId)
  ) {
    return [];
  }

  switch (notification.method) {
    case "thread/status/changed":
      return projectThreadStatus(state, params, threadId, tracking, sourceEventId);
    case "thread/settings/updated":
      return projectThreadSettings(state, params, threadId, sourceEventId);
    case "thread/goal/updated":
    case "thread/goal/cleared":
      return projectThreadGoal(state, notification.method, params, threadId, sourceEventId);
    case "turn/started":
      return projectTurnStarted(state, threadId, turnId, tracking, sourceEventId);
    case "item/started":
    case "item/completed":
      return projectThreadItem(
        state,
        notification.method,
        params,
        threadId,
        turnId,
        tracking,
        sourceEventId,
      );
    case "item/agentMessage/delta":
      return projectAgentMessageDelta(state, params, threadId, turnId, tracking, sourceEventId);
    case "item/commandExecution/outputDelta":
      return projectCommandOutputDelta(state, params, threadId, turnId, tracking, sourceEventId);
    case "item/fileChange/patchUpdated":
      return projectFileChangePatch(state, params, threadId, turnId, tracking, sourceEventId);
    case "item/mcpToolCall/progress":
      return projectMcpToolProgress(state, params, threadId, turnId, tracking, sourceEventId);
    case "item/reasoning/summaryPartAdded":
      return projectReasoningPartAdded(state, params, threadId, turnId, tracking, sourceEventId);
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/textDelta":
      return projectReasoningDelta(
        state,
        notification.method,
        params,
        threadId,
        turnId,
        tracking,
        sourceEventId,
      );
    case "turn/plan/updated":
      return projectTurnPlan(state, params, threadId, turnId, tracking, sourceEventId);
    case "turn/diff/updated":
      return projectTurnDiff(state, params, threadId, turnId, tracking, sourceEventId);
    case "turn/aborted":
    case "turn/cancelled":
    case "turn/completed":
    case "turn/failed":
      return projectTerminalTurn(
        state,
        notification.method,
        params,
        threadId,
        turnId,
        tracking,
        sourceEventId,
      );
    default:
      return [];
  }
}

export async function projectAppServerRequest(
  state: AppServerRuntimeEventProjectionState,
  request: AppServerRequest,
): Promise<RuntimeEventDraft[]> {
  if (!isApprovalServerRequest(request.method)) {
    if (state.rejectUnsupportedRequests) {
      await state.appServer.rejectRequest(
        request.id,
        -32601,
        `${request.method} is not supported by Agent Relay mobile yet.`,
      );
    }
    return [];
  }

  const approval = approvalMessageFromRequest(request);
  // A recognized request without routing metadata may belong to another
  // app-server client. Do not reject it from this centralized observer.
  if (!approval) {
    return [];
  }
  const tracking = threadTracking(state, approval.threadId);
  const sourceEventId = buildSourceEventId(state, {
    itemId: approval.approvalId,
    method: request.method,
    params: { requestId: request.id },
    threadId: approval.threadId,
    turnId: approval.turnId,
  });
  if (!rememberSourceEvent(state, sourceEventId, approval.threadId)) {
    return [];
  }

  ensureThread(state, approval.threadId, "running");
  tracking.observedInputRequest = true;
  if (approval.turnId) {
    tracking.activeTurnId = approval.turnId;
    tracking.lastTurnId = approval.turnId;
    state.activeTurnIdsByThreadId.set(approval.threadId, approval.turnId);
  }

  if (approval.kind === "structuredUserInput") {
    state.pendingApprovals.set(approval.approvalId, {
      appServer: state.appServer,
      kind: approval.kind,
      method: request.method,
      questions: approval.questions,
      requestId: request.id,
      threadId: approval.threadId,
      turnId: approval.turnId,
    });
    const thread = updateThread(state.threads, state.messagesByThreadId, approval.threadId, {
      state: "running",
    });
    return [
      runtimeEventDraft(
        state,
        sourceEventId,
        {
          type: "thread.input_request.created",
          request: pendingInputRequestFromApproval(approval, approval.threadId),
          thread,
        },
        { threadId: approval.threadId, turnId: approval.turnId },
      ),
    ];
  }

  const message = upsertSyntheticMessage(
    state.messagesByThreadId,
    approval.threadId,
    `approval-message-${request.id}`,
    {
      role: "status",
      kind: "approvalRequest",
      content: approval.content,
      details: approval.details,
      state: "completed",
      turnId: approval.turnId,
    },
  );
  state.pendingApprovals.set(approval.approvalId, {
    appServer: state.appServer,
    kind: approval.kind,
    messageId: message.id,
    method: request.method,
    requestId: request.id,
    threadId: approval.threadId,
    turnId: approval.turnId,
  });
  const thread = updateThread(state.threads, state.messagesByThreadId, approval.threadId, {
    state: "running",
  });
  return [
    runtimeEventDraft(
      state,
      sourceEventId,
      { type: "thread.message.created", thread, message },
      { itemId: message.id, threadId: approval.threadId, turnId: approval.turnId },
    ),
  ];
}

/** Projects startTurn/readThread return values through the same idempotent path. */
export function projectTurnSnapshot(
  state: AppServerRuntimeEventProjectionState,
  threadId: string,
  turn: AppServerTurn,
): RuntimeEventDraft[] {
  if (threadTracking(state, threadId).finalizedTurnIds.has(turn.id)) {
    return [];
  }
  const events = projectAppServerNotification(state, {
    method: "turn/started",
    params: { threadId, turn, turnId: turn.id },
  });
  for (const item of turn.items ?? []) {
    events.push(
      ...projectAppServerNotification(state, {
        method: "item/completed",
        params: { item, threadId, turnId: turn.id },
      }),
    );
  }
  if (!isAppServerTurnRunning(turn)) {
    events.push(
      ...projectAppServerNotification(state, {
        method: "turn/completed",
        params: { status: turn.status, threadId, turn, turnId: turn.id },
      }),
    );
  }
  return events;
}

function projectThreadStatus(
  state: AppServerRuntimeEventProjectionState,
  params: Record<string, unknown> | undefined,
  threadId: string,
  tracking: ThreadProjectionTracking,
  sourceEventId: string,
) {
  const nextState = mapAppServerThreadState(params?.status);
  ensureThread(state, threadId, nextState);
  // The daemon can briefly report idle before the terminal turn event. The
  // terminal event is authoritative while a turn is tracked as active.
  if (nextState !== "running" && tracking.activeTurnId) {
    return [];
  }
  const thread = updateThread(state.threads, state.messagesByThreadId, threadId, {
    state: nextState,
    ...(nextState === "running"
      ? { activeTurnOrigin: state.threads.get(threadId)?.activeTurnOrigin ?? "external" }
      : {}),
  });
  return [
    runtimeEventDraft(state, sourceEventId, { type: "thread.state.changed", thread }, { threadId }),
  ];
}

function projectThreadSettings(
  state: AppServerRuntimeEventProjectionState,
  params: Record<string, unknown> | undefined,
  threadId: string,
  sourceEventId: string,
) {
  ensureThread(state, threadId, "idle");
  const thread = updateThread(
    state.threads,
    state.messagesByThreadId,
    threadId,
    appServerThreadSettingsMetadata(params?.threadSettings),
  );
  return [
    runtimeEventDraft(state, sourceEventId, { type: "thread.state.changed", thread }, { threadId }),
  ];
}

function projectThreadGoal(
  state: AppServerRuntimeEventProjectionState,
  method: string,
  params: Record<string, unknown> | undefined,
  threadId: string,
  sourceEventId: string,
) {
  const thread = ensureThread(state, threadId, "idle");
  const goal =
    method === "thread/goal/updated"
      ? mapAppServerThreadGoal(appServerThreadGoalFromParams(params))
      : null;
  const updatedThread = rememberThreadGoal(state.threads, thread, goal);
  return [
    runtimeEventDraft(
      state,
      sourceEventId,
      { type: "thread.goal.updated", goal, thread: updatedThread },
      { threadId },
    ),
  ];
}

function projectTurnStarted(
  state: AppServerRuntimeEventProjectionState,
  threadId: string,
  turnId: string | undefined,
  tracking: ThreadProjectionTracking,
  sourceEventId: string,
) {
  ensureThread(state, threadId, "running");
  if (turnId && tracking.activeTurnId !== turnId) {
    tracking.activeTurnId = turnId;
    tracking.lastTurnId = turnId;
    tracking.assistantMessageId = undefined;
    tracking.commandOutputByItemId.clear();
    tracking.deltaOrdinalsByItemId.clear();
    tracking.observedInputRequest = false;
    tracking.producedTurnOutput = false;
    tracking.reasoningPartsByItemId.clear();
    state.activeTurnIdsByThreadId.set(threadId, turnId);
  }
  const thread = updateThread(state.threads, state.messagesByThreadId, threadId, {
    activeTurnOrigin: state.threads.get(threadId)?.activeTurnOrigin ?? "external",
    state: "running",
  });
  return [
    runtimeEventDraft(
      state,
      sourceEventId,
      { type: "thread.state.changed", thread },
      { threadId, turnId },
    ),
  ];
}

function projectThreadItem(
  state: AppServerRuntimeEventProjectionState,
  method: "item/completed" | "item/started",
  params: Record<string, unknown> | undefined,
  threadId: string,
  turnId: string | undefined,
  tracking: ThreadProjectionTracking,
  sourceEventId: string,
) {
  const item = params?.item;
  if (!isAppServerThreadItem(item)) {
    return [];
  }
  ensureThread(state, threadId, "running");
  rememberActiveTurn(state, threadId, turnId, tracking);
  if (item.type === "userMessage") {
    const localUserMessage = state.localUserMessagesByThreadId.get(threadId);
    if (localUserMessage?.canonicalItemId === item.id) {
      return [];
    }
    const replacedLocalMessage = replacePendingLocalUserMessage(
      state,
      threadId,
      turnId,
      item,
      localUserMessage,
    );
    if (replacedLocalMessage) {
      if (localUserMessage) {
        localUserMessage.canonicalItemId = item.id;
      }
      return [];
    }
  }
  const existingMessage = state.messagesByThreadId
    .get(threadId)
    ?.find((message) => message.id === item.id);
  let message = upsertAppServerItemMessage(state.messagesByThreadId, threadId, turnId, item);
  if (!message) {
    return [];
  }
  if (isReasoningItem(item)) {
    if (method === "item/started") {
      const hasStartedContent = reasoningItemHasContent(item);
      message = updateMessage(state.messagesByThreadId, threadId, item.id, {
        content:
          hasStartedContent || !existingMessage?.content
            ? hasStartedContent
              ? message.content
              : ""
            : existingMessage.content,
        details:
          hasStartedContent || !existingMessage?.details
            ? message.details
            : existingMessage.details,
        state: "streaming",
      });
      seedReasoningParts(tracking, item);
    } else {
      const completedWithoutContent = !reasoningItemHasContent(item);
      message = updateMessage(state.messagesByThreadId, threadId, item.id, {
        content:
          completedWithoutContent && existingMessage?.content
            ? existingMessage.content
            : message.content,
        details:
          completedWithoutContent && existingMessage?.details
            ? existingMessage.details
            : message.details,
        state: "completed",
      });
      tracking.reasoningPartsByItemId.delete(item.id);
    }
  }
  if (item.type === "commandExecution") {
    const commandItem = item as Extract<AppServerThreadItem, { type: "commandExecution" }>;
    const reportedOutput =
      typeof commandItem.aggregatedOutput === "string" ? commandItem.aggregatedOutput : undefined;
    const existingOutput = stringMessageDetail(existingMessage, "output");
    const output = reportedOutput ?? tracking.commandOutputByItemId.get(item.id) ?? existingOutput;
    if (output !== undefined) {
      message = updateMessage(state.messagesByThreadId, threadId, item.id, {
        details: largeTextDetails(message.details, "output", output),
        state: method === "item/started" ? "streaming" : "completed",
      });
    } else if (method === "item/started") {
      message = updateMessage(state.messagesByThreadId, threadId, item.id, {
        state: "streaming",
      });
    }
    if (method === "item/started") {
      tracking.commandOutputByItemId.set(item.id, output ?? "");
    } else {
      tracking.commandOutputByItemId.delete(item.id);
    }
  }
  if (item.type === "fileChange" && existingMessage) {
    message = updateMessage(state.messagesByThreadId, threadId, item.id, {
      details: mergeFileChangeDetails(existingMessage.details, message.details),
      state: method === "item/started" ? "streaming" : "completed",
    });
  } else if (item.type === "fileChange" && method === "item/started") {
    message = updateMessage(state.messagesByThreadId, threadId, item.id, {
      state: "streaming",
    });
  }
  if (item.type === "mcpToolCall") {
    const progress = stringMessageDetail(existingMessage, "progress");
    message = updateMessage(state.messagesByThreadId, threadId, item.id, {
      details: progress ? { ...message.details, progress } : message.details,
      state: method === "item/started" ? "streaming" : "completed",
    });
  }
  if (message.role !== "user") {
    tracking.producedTurnOutput = true;
  }
  if (message.role === "assistant") {
    tracking.assistantMessageId = message.id;
  }
  const thread = updateThread(state.threads, state.messagesByThreadId, threadId, {
    lastResult: message.role === "assistant" ? message.content : undefined,
    state: "running",
  });
  const type =
    method === "item/completed" && (message.role === "assistant" || message.kind === "thinking")
      ? "thread.message.completed"
      : "thread.message.created";
  return [
    runtimeEventDraft(
      state,
      sourceEventId,
      { type, thread, message },
      { itemId: message.id, threadId, turnId },
    ),
  ];
}

function replacePendingLocalUserMessage(
  state: AppServerRuntimeEventProjectionState,
  threadId: string,
  turnId: string | undefined,
  item: AppServerThreadItem,
  registered: RegisteredLocalUserMessage | undefined,
) {
  const candidates = registered
    ? [registered]
    : [...(state.messagesByThreadId.get(threadId) ?? [])]
        .reverse()
        .filter((message) => message.role === "user" && !message.turnId)
        .map((message) => ({ content: message.content, id: message.id }));
  return candidates.some((candidate) =>
    Boolean(
      replaceDuplicateInitialUserMessage(
        state.messagesByThreadId,
        threadId,
        turnId,
        item,
        candidate.id,
        candidate.content,
      ),
    ),
  );
}

function projectReasoningPartAdded(
  state: AppServerRuntimeEventProjectionState,
  params: Record<string, unknown> | undefined,
  threadId: string,
  turnId: string | undefined,
  tracking: ThreadProjectionTracking,
  sourceEventId: string,
) {
  const itemId = firstString(params, ["itemId"]);
  if (!itemId) {
    return [];
  }
  ensureThread(state, threadId, "running");
  rememberActiveTurn(state, threadId, turnId, tracking);
  const ensured = ensureReasoningMessage(state, threadId, turnId, itemId);
  if (ensured.message.state === "completed" || !ensured.created) {
    return [];
  }
  tracking.producedTurnOutput = true;
  const thread = updateThread(state.threads, state.messagesByThreadId, threadId, {
    state: "running",
  });
  return [
    runtimeEventDraft(
      state,
      sourceEventId,
      { type: "thread.message.created", thread, message: ensured.message },
      { identity: "reasoning-created", itemId, threadId, turnId },
    ),
  ];
}

function projectReasoningDelta(
  state: AppServerRuntimeEventProjectionState,
  method: "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta",
  params: Record<string, unknown> | undefined,
  threadId: string,
  turnId: string | undefined,
  tracking: ThreadProjectionTracking,
  sourceEventId: string,
) {
  const itemId = firstString(params, ["itemId"]);
  const delta = typeof params?.delta === "string" ? params.delta : undefined;
  if (!itemId || !delta) {
    return [];
  }
  ensureThread(state, threadId, "running");
  rememberActiveTurn(state, threadId, turnId, tracking);
  const ensured = ensureReasoningMessage(state, threadId, turnId, itemId);
  if (ensured.message.state === "completed") {
    return [];
  }

  const partKind = method === "item/reasoning/summaryTextDelta" ? "summary" : "content";
  const partIndex = reasoningPartIndex(params, partKind);
  const partKey = `${partKind}:${partIndex}`;
  const parts = reasoningParts(tracking, itemId);
  const existingPart = parts.get(partKey);
  const separator = existingPart === undefined && ensured.message.content ? "\n\n" : "";
  const emittedDelta = `${separator}${delta}`;
  const offset = ensured.message.content.length;
  parts.set(partKey, `${existingPart ?? ""}${delta}`);

  const message = updateMessage(state.messagesByThreadId, threadId, itemId, {
    content: `${ensured.message.content}${emittedDelta}`,
    details: reasoningDetailsWithDelta(ensured.message.details, partKind, partIndex, delta),
    state: "streaming",
  });
  const ordinal = (tracking.deltaOrdinalsByItemId.get(itemId) ?? 0) + 1;
  tracking.deltaOrdinalsByItemId.set(itemId, ordinal);
  tracking.producedTurnOutput = true;
  const thread = updateThread(state.threads, state.messagesByThreadId, threadId, {
    state: "running",
  });
  const events: RuntimeEventDraft[] = [];
  if (ensured.created) {
    events.push(
      runtimeEventDraft(
        state,
        sourceEventId,
        { type: "thread.message.created", thread, message: ensured.message },
        { identity: "reasoning-created", itemId, threadId, turnId },
      ),
    );
  }
  events.push(
    runtimeEventDraft(
      state,
      sourceEventId,
      { type: "thread.message.delta", delta: emittedDelta, messageId: itemId, offset, threadId },
      {
        identity: { content: message.content, ordinal, partIndex, partKind },
        itemId,
        threadId,
        turnId,
      },
    ),
  );
  return events;
}

function projectAgentMessageDelta(
  state: AppServerRuntimeEventProjectionState,
  params: Record<string, unknown> | undefined,
  threadId: string,
  turnId: string | undefined,
  tracking: ThreadProjectionTracking,
  sourceEventId: string,
) {
  const itemId = firstString(params, ["itemId"]);
  const delta = firstString(params, ["delta"]);
  if (!itemId || !delta) {
    return [];
  }
  ensureThread(state, threadId, "running");
  rememberActiveTurn(state, threadId, turnId, tracking);
  let existingMessage = state.messagesByThreadId
    .get(threadId)
    ?.find((message) => message.id === itemId);
  const createdMessage = existingMessage
    ? undefined
    : appendMessageWithId(state.messagesByThreadId, threadId, itemId, {
        role: "assistant",
        content: "",
        state: "streaming",
        turnId,
      });
  existingMessage ??= createdMessage;
  const existingContent = existingMessage?.content ?? "";
  // Exact repeated chunks are ambiguous without a protocol source sequence.
  // Preserve them as incremental text rather than silently dropping valid
  // output. Strictly longer prefix payloads are treated as cumulative deltas.
  const normalizedDelta =
    delta.length > existingContent.length && delta.startsWith(existingContent)
      ? delta.slice(existingContent.length)
      : delta;
  const message = updateMessage(state.messagesByThreadId, threadId, itemId, {
    content: `${existingContent}${normalizedDelta}`,
    state: "streaming",
  });
  const ordinal = (tracking.deltaOrdinalsByItemId.get(itemId) ?? 0) + 1;
  tracking.deltaOrdinalsByItemId.set(itemId, ordinal);
  tracking.assistantMessageId = itemId;
  tracking.producedTurnOutput = true;
  const thread = updateThread(state.threads, state.messagesByThreadId, threadId, {
    lastResult: message.content,
    state: "running",
  });
  if (!normalizedDelta) {
    return [];
  }
  const events: RuntimeEventDraft[] = [];
  if (createdMessage) {
    events.push(
      runtimeEventDraft(
        state,
        sourceEventId,
        { type: "thread.message.created", thread, message: createdMessage },
        { identity: "assistant-created", itemId, threadId, turnId },
      ),
    );
  }
  events.push(
    runtimeEventDraft(
      state,
      sourceEventId,
      {
        type: "thread.message.delta",
        delta: normalizedDelta,
        messageId: itemId,
        offset: existingContent.length,
        threadId,
      },
      { identity: { content: message.content, ordinal }, itemId, threadId, turnId },
    ),
  );
  return events;
}

function projectCommandOutputDelta(
  state: AppServerRuntimeEventProjectionState,
  params: Record<string, unknown> | undefined,
  threadId: string,
  turnId: string | undefined,
  tracking: ThreadProjectionTracking,
  sourceEventId: string,
) {
  const itemId = firstString(params, ["itemId"]);
  const delta = typeof params?.delta === "string" ? params.delta : undefined;
  if (!itemId || !delta) {
    return [];
  }
  ensureThread(state, threadId, "running");
  rememberActiveTurn(state, threadId, turnId, tracking);
  const existing = state.messagesByThreadId.get(threadId)?.find((message) => message.id === itemId);
  const previousOutput =
    tracking.commandOutputByItemId.get(itemId) ?? stringMessageDetail(existing, "output") ?? "";
  const output = `${previousOutput}${delta}`;
  tracking.commandOutputByItemId.set(itemId, output);
  const message = existing
    ? updateMessage(state.messagesByThreadId, threadId, itemId, {
        details: largeTextDetails(existing.details, "output", output),
        state: "streaming",
      })
    : appendMessageWithId(state.messagesByThreadId, threadId, itemId, {
        role: "tool",
        kind: "commandExecution",
        content: "Command output",
        details: largeTextDetails(undefined, "output", output),
        state: "streaming",
        turnId,
      });
  const ordinal = (tracking.deltaOrdinalsByItemId.get(itemId) ?? 0) + 1;
  tracking.deltaOrdinalsByItemId.set(itemId, ordinal);
  tracking.producedTurnOutput = true;
  const thread = updateThread(state.threads, state.messagesByThreadId, threadId, {
    state: "running",
  });
  // item/completed publishes the authoritative accumulated output; avoid
  // persisting a growing full-message snapshot for every output chunk.
  if (existing) {
    return [];
  }
  return [
    runtimeEventDraft(
      state,
      sourceEventId,
      { type: "thread.message.created", thread, message },
      { identity: { ordinal }, itemId, threadId, turnId },
    ),
  ];
}

function projectFileChangePatch(
  state: AppServerRuntimeEventProjectionState,
  params: Record<string, unknown> | undefined,
  threadId: string,
  turnId: string | undefined,
  tracking: ThreadProjectionTracking,
  sourceEventId: string,
) {
  const itemId = firstString(params, ["itemId"]);
  if (!itemId) {
    return [];
  }
  const changes = normalizeFileChanges(Array.isArray(params?.changes) ? params.changes : []);
  const patch = fileChangePatch(changes);
  ensureThread(state, threadId, "running");
  rememberActiveTurn(state, threadId, turnId, tracking);
  const existing = state.messagesByThreadId.get(threadId)?.find((message) => message.id === itemId);
  const details = fileChangeDetails(existing?.details, changes, patch);
  const message = existing
    ? updateMessage(state.messagesByThreadId, threadId, itemId, {
        content: summarizeFileChanges(changes),
        details,
        state: existing.state === "completed" ? "completed" : "streaming",
      })
    : appendMessageWithId(state.messagesByThreadId, threadId, itemId, {
        role: "tool",
        kind: "fileChange",
        content: summarizeFileChanges(changes),
        details,
        state: "streaming",
        turnId,
      });
  tracking.producedTurnOutput = true;
  const thread = updateThread(state.threads, state.messagesByThreadId, threadId, {
    state: "running",
  });
  return [
    runtimeEventDraft(
      state,
      sourceEventId,
      { type: "thread.message.created", thread, message },
      { identity: { changes, patch }, itemId, threadId, turnId },
    ),
  ];
}

function projectMcpToolProgress(
  state: AppServerRuntimeEventProjectionState,
  params: Record<string, unknown> | undefined,
  threadId: string,
  turnId: string | undefined,
  tracking: ThreadProjectionTracking,
  sourceEventId: string,
) {
  const itemId = firstString(params, ["itemId"]);
  const progress = firstString(params, ["message"]);
  if (!itemId || !progress) {
    return [];
  }
  ensureThread(state, threadId, "running");
  rememberActiveTurn(state, threadId, turnId, tracking);
  const existing = state.messagesByThreadId.get(threadId)?.find((message) => message.id === itemId);
  const message = existing
    ? updateMessage(state.messagesByThreadId, threadId, itemId, {
        details: { ...existing.details, progress },
        state: existing.state === "completed" ? "completed" : "streaming",
      })
    : appendMessageWithId(state.messagesByThreadId, threadId, itemId, {
        role: "tool",
        kind: "toolActivity",
        content: "MCP tool call",
        details: { progress },
        state: "streaming",
        turnId,
      });
  tracking.producedTurnOutput = true;
  const thread = updateThread(state.threads, state.messagesByThreadId, threadId, {
    state: "running",
  });
  return [
    runtimeEventDraft(
      state,
      sourceEventId,
      { type: "thread.message.created", thread, message },
      { identity: progress, itemId, threadId, turnId },
    ),
  ];
}

function projectTurnDiff(
  state: AppServerRuntimeEventProjectionState,
  params: Record<string, unknown> | undefined,
  threadId: string,
  turnId: string | undefined,
  tracking: ThreadProjectionTracking,
  sourceEventId: string,
) {
  const diff = typeof params?.diff === "string" ? params.diff : undefined;
  if (diff === undefined || !turnId) {
    return [];
  }
  ensureThread(state, threadId, "running");
  rememberActiveTurn(state, threadId, turnId, tracking);
  const messages = state.messagesByThreadId.get(threadId) ?? [];
  const existing = [...messages]
    .reverse()
    .find((message) => message.turnId === turnId && message.kind === "fileChange");
  if (!existing && !diff) {
    return [];
  }
  const messageId = existing?.id ?? `turn-diff-${turnId}`;
  const details = largeTextDetails(existing?.details, "patch", diff);
  const message = existing
    ? updateMessage(state.messagesByThreadId, threadId, messageId, {
        details,
        state: existing.state === "completed" ? "completed" : "streaming",
      })
    : appendMessageWithId(state.messagesByThreadId, threadId, messageId, {
        role: "tool",
        kind: "fileChange",
        content: "Files changed",
        details: { ...details, changes: [] },
        state: "streaming",
        turnId,
      });
  tracking.producedTurnOutput = true;
  const thread = updateThread(state.threads, state.messagesByThreadId, threadId, {
    state: "running",
  });
  return [
    runtimeEventDraft(
      state,
      sourceEventId,
      { type: "thread.message.created", thread, message },
      { identity: diff, itemId: message.id, threadId, turnId },
    ),
  ];
}

function projectTurnPlan(
  state: AppServerRuntimeEventProjectionState,
  params: Record<string, unknown> | undefined,
  threadId: string,
  turnId: string | undefined,
  tracking: ThreadProjectionTracking,
  sourceEventId: string,
) {
  ensureThread(state, threadId, "running");
  rememberActiveTurn(state, threadId, turnId, tracking);
  const content = planContentFromRecord(params);
  const details = planDetailsFromRecord(params);
  const messageId = `plan-${shortHash(stableStringify({ content, details, threadId, turnId }))}`;
  const message = upsertSyntheticMessage(state.messagesByThreadId, threadId, messageId, {
    role: "status",
    kind: "plan",
    content: content || "Plan updated",
    details,
    state: "completed",
    turnId,
  });
  tracking.producedTurnOutput = true;
  const thread = updateThread(state.threads, state.messagesByThreadId, threadId, {
    state: "running",
  });
  return [
    runtimeEventDraft(
      state,
      sourceEventId,
      { type: "thread.message.created", thread, message },
      { identity: { content, details }, itemId: message.id, threadId, turnId },
    ),
  ];
}

function projectTerminalTurn(
  state: AppServerRuntimeEventProjectionState,
  method: string,
  params: Record<string, unknown> | undefined,
  threadId: string,
  turnId: string | undefined,
  tracking: ThreadProjectionTracking,
  sourceEventId: string,
) {
  const terminalTurnId = turnId ?? tracking.activeTurnId;
  if (terminalTurnId && tracking.finalizedTurnIds.has(terminalTurnId)) {
    return [];
  }
  if (terminalTurnId) {
    tracking.finalizedTurnIds.add(terminalTurnId);
    tracking.lastTurnId = terminalTurnId;
  }
  ensureThread(state, threadId, "running");
  const terminalState = terminalTurnState(method, params);
  const events: RuntimeEventDraft[] = [];

  if (tracking.assistantMessageId) {
    const assistantMessage = state.messagesByThreadId
      .get(threadId)
      ?.find((message) => message.id === tracking.assistantMessageId);
    if (assistantMessage?.state === "streaming") {
      const completedMessage = updateMessage(
        state.messagesByThreadId,
        threadId,
        assistantMessage.id,
        { state: "completed" },
      );
      const runningThread = updateThread(state.threads, state.messagesByThreadId, threadId, {
        state: "running",
      });
      events.push(
        runtimeEventDraft(
          state,
          sourceEventId,
          { type: "thread.message.completed", message: completedMessage, thread: runningThread },
          {
            identity: "assistant-completed",
            itemId: completedMessage.id,
            threadId,
            turnId: terminalTurnId,
          },
        ),
      );
    }
  }

  if (
    terminalState === "completed" &&
    !tracking.producedTurnOutput &&
    !tracking.observedInputRequest
  ) {
    const content = "Codex finished this turn without returning a plan or response.";
    const message = upsertSyntheticMessage(
      state.messagesByThreadId,
      threadId,
      `empty-turn-${terminalTurnId ?? shortHash(sourceEventId)}`,
      { role: "error", content, state: "failed", turnId: terminalTurnId },
    );
    const thread = updateThread(state.threads, state.messagesByThreadId, threadId, {
      lastError: content,
      state: "failed",
    });
    events.push(
      runtimeEventDraft(
        state,
        sourceEventId,
        { type: "thread.message.created", thread, message },
        { identity: "empty-message", itemId: message.id, threadId, turnId: terminalTurnId },
      ),
      runtimeEventDraft(
        state,
        sourceEventId,
        { type: "thread.error", thread, error: apiError("codex_empty_response", content).error },
        { identity: "empty-error", threadId, turnId: terminalTurnId },
      ),
    );
    finishTurnTracking(state, threadId, tracking, terminalTurnId);
    return events;
  }

  const lastError = terminalState === "failed" ? turnErrorMessage(params) : undefined;
  const thread = updateThread(state.threads, state.messagesByThreadId, threadId, {
    lastError,
    state: terminalState,
  });
  events.push(
    runtimeEventDraft(
      state,
      sourceEventId,
      { type: "thread.state.changed", thread },
      { identity: terminalState, threadId, turnId: terminalTurnId },
    ),
  );

  if (terminalState === "failed") {
    const error = apiError("codex_run_failed", lastError ?? "Codex turn did not complete.").error;
    const message = upsertSyntheticMessage(
      state.messagesByThreadId,
      threadId,
      `failed-turn-${terminalTurnId ?? shortHash(sourceEventId)}`,
      { role: "error", content: error.message, state: "failed", turnId: terminalTurnId },
    );
    const failedThread = updateThread(state.threads, state.messagesByThreadId, threadId, {
      lastError: error.message,
      state: "failed",
    });
    events.push(
      runtimeEventDraft(
        state,
        sourceEventId,
        { type: "thread.message.created", thread: failedThread, message },
        { identity: "failure-message", itemId: message.id, threadId, turnId: terminalTurnId },
      ),
      runtimeEventDraft(
        state,
        sourceEventId,
        { type: "thread.error", thread: failedThread, error },
        { identity: "failure-error", threadId, turnId: terminalTurnId },
      ),
    );
  }
  finishTurnTracking(state, threadId, tracking, terminalTurnId);
  return events;
}

function runtimeEventDraft(
  state: AppServerRuntimeEventProjectionState,
  sourceEventId: string,
  event: StreamThreadRunEvent,
  metadata: {
    identity?: unknown;
    itemId?: string;
    threadId: string;
    turnId?: string;
  },
): RuntimeEventDraft {
  const parsed = StreamThreadRunEventSchema.parse(event);
  const suffix = shortHash(
    stableStringify({
      eventType: parsed.type,
      identity: metadata.identity,
      itemId: metadata.itemId,
    }),
  );
  return {
    eventId: `${sourceEventId}:${parsed.type}:${suffix}`,
    itemId: metadata.itemId,
    payload: toJsonValue(parsed),
    runtimeId: state.runtimeId,
    threadId: metadata.threadId,
    turnId: metadata.turnId,
    type: parsed.type,
  };
}

function buildSourceEventId(
  state: AppServerRuntimeEventProjectionState,
  input: {
    itemId?: string;
    method: string;
    params: unknown;
    threadId: string;
    turnId?: string;
  },
) {
  const semanticParams = sourceIdentityParams(input.method, input.params);
  return [
    "app-server",
    shortHash(state.runtimeId),
    input.method,
    input.threadId,
    input.turnId ?? "-",
    input.itemId ?? "-",
    shortHash(stableStringify(semanticParams)),
  ].join(":");
}

function sourceIdentityParams(method: string, value: unknown): unknown {
  const params = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  switch (method) {
    case "thread/status/changed":
      return { status: params.status };
    case "thread/settings/updated":
      return {
        revision: params.relaySettingsRevision,
        threadSettings: params.threadSettings,
      };
    case "thread/goal/updated":
    case "thread/goal/cleared":
      return { goal: params.goal ?? null };
    case "turn/started":
      return {};
    case "item/started":
    case "item/completed":
      return { item: params.item };
    case "item/agentMessage/delta":
    case "item/commandExecution/outputDelta":
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/textDelta":
      return {
        delta: params.delta,
        offset: params.relayContentLength,
        ordinal: params.relayDeltaOrdinal,
      };
    case "turn/plan/updated":
      return { content: planContentFromRecord(params), details: planDetailsFromRecord(params) };
    case "turn-terminal":
      return {
        error: params.relayTerminalError,
        state: params.relayTerminalState,
      };
    default:
      return params;
  }
}

function canonicalNotificationMethod(method: string) {
  return ["turn/aborted", "turn/cancelled", "turn/completed", "turn/failed"].includes(method)
    ? "turn-terminal"
    : method;
}

function isTextDeltaNotification(method: string) {
  return (
    method === "item/agentMessage/delta" ||
    method === "item/commandExecution/outputDelta" ||
    method === "item/reasoning/summaryTextDelta" ||
    method === "item/reasoning/textDelta"
  );
}

function deltaIdentityParams(
  state: AppServerRuntimeEventProjectionState,
  params: Record<string, unknown> | undefined,
  threadId: string,
  tracking: ThreadProjectionTracking,
) {
  const itemId = firstString(params, ["itemId"]);
  const existingContent = itemId
    ? (state.messagesByThreadId.get(threadId)?.find((message) => message.id === itemId)?.content ??
      "")
    : "";
  return {
    ...params,
    relayContentLength: existingContent.length,
    relayDeltaOrdinal: itemId ? (tracking.deltaOrdinalsByItemId.get(itemId) ?? 0) + 1 : 0,
  };
}

function notificationItemId(method: string, params: Record<string, unknown> | undefined) {
  if (method === "item/started" || method === "item/completed") {
    const item = params?.item;
    return item && typeof item === "object"
      ? firstString(item as Record<string, unknown>, ["id"])
      : undefined;
  }
  return firstString(params, ["itemId"]);
}

function shouldRememberNotification(method: string) {
  return (
    method === "turn/started" ||
    method === "item/started" ||
    method === "item/completed" ||
    method === "item/agentMessage/delta" ||
    method === "item/commandExecution/outputDelta" ||
    method === "item/fileChange/patchUpdated" ||
    method === "item/mcpToolCall/progress" ||
    method === "item/reasoning/summaryPartAdded" ||
    method === "item/reasoning/summaryTextDelta" ||
    method === "item/reasoning/textDelta" ||
    method === "turn/diff/updated" ||
    method === "turn/plan/updated" ||
    method === "turn/aborted" ||
    method === "turn/cancelled" ||
    method === "turn/completed" ||
    method === "turn/failed"
  );
}

function settingsIdentityParams(
  params: Record<string, unknown> | undefined,
  tracking: ThreadProjectionTracking,
) {
  tracking.settingsRevision += 1;
  return { ...params, relaySettingsRevision: tracking.settingsRevision };
}

function rememberSourceEvent(
  state: AppServerRuntimeEventProjectionState,
  eventId: string,
  threadId: string,
) {
  if (state.rememberedSourceEventIds.has(eventId)) {
    return false;
  }
  if (state.rememberedSourceEventIds.size >= maxRememberedSourceEvents) {
    const oldest = state.rememberedSourceEventIds.keys().next().value;
    if (oldest) {
      state.rememberedSourceEventIds.delete(oldest);
    }
  }
  state.rememberedSourceEventIds.set(eventId, threadId);
  return true;
}

function eventThreadId(params: unknown) {
  const record = recordParams({ params });
  return firstString(record, ["threadId", "conversationId"]);
}

function assertProjectionThreadReady(
  state: AppServerRuntimeEventProjectionState,
  threadId: string | undefined,
) {
  if (threadId && state.invalidatedThreadIds.has(threadId)) {
    throw new Error(`App-server projection for thread ${threadId} requires a reseed.`);
  }
}

function threadTracking(state: AppServerRuntimeEventProjectionState, threadId: string) {
  const existing = state.trackingByThreadId.get(threadId);
  if (existing) {
    return existing;
  }
  const tracking: ThreadProjectionTracking = {
    activeTurnId: state.activeTurnIdsByThreadId.get(threadId),
    commandOutputByItemId: new Map(),
    deltaOrdinalsByItemId: new Map(),
    finalizedTurnIds: new Set(),
    observedInputRequest: false,
    producedTurnOutput: false,
    reasoningPartsByItemId: new Map(),
    settingsRevision: 0,
  };
  state.trackingByThreadId.set(threadId, tracking);
  return tracking;
}

function rememberActiveTurn(
  state: AppServerRuntimeEventProjectionState,
  threadId: string,
  turnId: string | undefined,
  tracking: ThreadProjectionTracking,
) {
  if (!turnId) {
    return;
  }
  tracking.activeTurnId = turnId;
  tracking.lastTurnId = turnId;
  state.activeTurnIdsByThreadId.set(threadId, turnId);
}

function finishTurnTracking(
  state: AppServerRuntimeEventProjectionState,
  threadId: string,
  tracking: ThreadProjectionTracking,
  terminalTurnId: string | undefined,
) {
  if (!terminalTurnId || state.activeTurnIdsByThreadId.get(threadId) === terminalTurnId) {
    state.activeTurnIdsByThreadId.delete(threadId);
  }
  if (!terminalTurnId || tracking.activeTurnId === terminalTurnId) {
    tracking.activeTurnId = undefined;
    tracking.assistantMessageId = undefined;
    tracking.commandOutputByItemId.clear();
    tracking.observedInputRequest = false;
    tracking.producedTurnOutput = false;
    tracking.reasoningPartsByItemId.clear();
    state.localUserMessagesByThreadId.delete(threadId);
  }
}

function ensureThread(
  state: AppServerRuntimeEventProjectionState,
  threadId: string,
  threadState: ThreadSummary["state"],
) {
  const existing = state.threads.get(threadId);
  if (existing) {
    return existing;
  }
  const now = new Date().toISOString();
  const thread = ThreadSummarySchema.parse({
    id: threadId,
    title: "Codex thread",
    createdAt: now,
    updatedAt: now,
    state: threadState,
    source: "app-server",
    runtimeId: state.runtimeId,
    messageCount: state.messagesByThreadId.get(threadId)?.length ?? 0,
  });
  state.threads.set(threadId, thread);
  return thread;
}

function upsertSyntheticMessage(
  messagesByThreadId: Map<string, ChatMessage[]>,
  threadId: string,
  messageId: string,
  input: Parameters<typeof appendMessageWithId>[3],
) {
  if (messagesByThreadId.get(threadId)?.some((message) => message.id === messageId)) {
    return updateMessage(messagesByThreadId, threadId, messageId, input);
  }
  return appendMessageWithId(messagesByThreadId, threadId, messageId, input);
}

function ensureReasoningMessage(
  state: AppServerRuntimeEventProjectionState,
  threadId: string,
  turnId: string | undefined,
  itemId: string,
) {
  const existing = state.messagesByThreadId.get(threadId)?.find((message) => message.id === itemId);
  if (existing) {
    return { created: false, message: existing };
  }
  return {
    created: true,
    message: appendMessageWithId(state.messagesByThreadId, threadId, itemId, {
      role: "reasoning",
      kind: "thinking",
      content: "",
      details: { content: [], summary: [] },
      state: "streaming",
      turnId,
    }),
  };
}

function reasoningParts(tracking: ThreadProjectionTracking, itemId: string) {
  const existing = tracking.reasoningPartsByItemId.get(itemId);
  if (existing) {
    return existing;
  }
  const parts = new Map<string, string>();
  tracking.reasoningPartsByItemId.set(itemId, parts);
  return parts;
}

function seedReasoningParts(tracking: ThreadProjectionTracking, item: AppServerReasoningItem) {
  const parts = reasoningParts(tracking, item.id);
  item.summary?.forEach((value, index) => parts.set(`summary:${index}`, value));
  item.content?.forEach((value, index) => parts.set(`content:${index}`, value));
}

function reasoningItemHasContent(item: AppServerReasoningItem) {
  return [...(item.summary ?? []), ...(item.content ?? [])].some((value) => value.trim());
}

function reasoningPartIndex(
  params: Record<string, unknown> | undefined,
  partKind: "content" | "summary",
) {
  return firstNumber(params, [partKind === "summary" ? "summaryIndex" : "contentIndex"]) ?? 0;
}

function reasoningDetailsWithDelta(
  details: ChatMessage["details"],
  partKind: "content" | "summary",
  partIndex: number,
  delta: string,
) {
  const parts = Array.isArray(details?.[partKind])
    ? details[partKind].map((value) => (typeof value === "string" ? value : ""))
    : [];
  while (parts.length <= partIndex) {
    parts.push("");
  }
  parts[partIndex] = `${parts[partIndex] ?? ""}${delta}`;
  return { ...details, [partKind]: parts };
}

function stringMessageDetail(message: ChatMessage | undefined, key: string) {
  return stringDetailValue(message?.details, key);
}

function stringDetailValue(details: ChatMessage["details"], key: string) {
  const value = details?.[key];
  return typeof value === "string" ? value : undefined;
}

function largeTextDetails(
  details: ChatMessage["details"],
  field: "output" | "patch",
  value: string | undefined,
) {
  const preview = largeTextPreview(value);
  return {
    ...details,
    [field]: preview?.text,
    [`${field}OriginalLength`]: preview?.originalLength,
    [`${field}Truncated`]: preview?.truncated,
  };
}

function fileChangeDetails(
  existingDetails: ChatMessage["details"],
  changes: ReturnType<typeof normalizeFileChanges>,
  patch: string | undefined,
) {
  return {
    ...largeTextDetails(existingDetails, "patch", patch),
    changes,
  };
}

function mergeFileChangeDetails(
  liveDetails: ChatMessage["details"],
  completedDetails: ChatMessage["details"],
) {
  const liveChanges = normalizeFileChanges(
    Array.isArray(liveDetails?.changes) ? liveDetails.changes : [],
  );
  const completedChanges = normalizeFileChanges(
    Array.isArray(completedDetails?.changes) ? completedDetails.changes : [],
  );
  const liveByPath = new Map(liveChanges.map((change) => [change.path, change]));
  const changes =
    completedChanges.length > 0
      ? completedChanges.map((change) => ({ ...liveByPath.get(change.path), ...change }))
      : liveChanges;
  const completedPatch = stringDetailValue(completedDetails, "patch");
  if (completedPatch !== undefined) {
    return { ...liveDetails, ...completedDetails, changes };
  }
  const livePatch = stringDetailValue(liveDetails, "patch") ?? fileChangePatch(changes);
  return {
    ...completedDetails,
    ...largeTextDetails(liveDetails, "patch", livePatch),
    changes,
  };
}

function isAppServerThreadItem(value: unknown): value is AppServerThreadItem {
  if (!value || typeof value !== "object") {
    return false;
  }
  const item = value as Record<string, unknown>;
  return typeof item.id === "string" && item.id.length > 0 && typeof item.type === "string";
}

function isReasoningItem(item: AppServerThreadItem): item is AppServerReasoningItem {
  return item.type === "reasoning";
}

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortJsonValue(value));
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonValue);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, sortJsonValue(entry)]),
  );
}

function shortHash(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 20);
}
