/**
 * In-memory thread/message bookkeeping shared by every route: append/update/
 * replace messages, dedupe across app-server and local history sources,
 * thread metadata upkeep, and detail-response shaping. Pure map surgery --
 * no HTTP or process concerns.
 */
import {
  ChatMessageSchema,
  stripPromptSkillMentions,
  ThreadDetailResponseSchema,
  ThreadMessageDetailResponseSchema,
  ThreadSummarySchema,
  type ApprovalMode,
  type ChatMessage,
  type PendingInputRequest,
  type ReasoningEffort,
  type SandboxMode,
  type ThreadCollaborationMode,
  type ThreadGoal,
  type ThreadMessageDetailField,
  type ThreadSummary,
  type RuntimeMode,
} from "./api-schema.js";
import type { AppServerThread, AppServerThreadItem, CodexAppServerClient } from "./app-server.js";
import {
  appServerTurnShell,
  appServerUserMessageSkills,
  appServerUserMessageText,
  mapAppServerItem,
  mapAppServerThread,
} from "./app-server-mapping.js";
import type { CodexClient } from "./codex.js";
import { relayDebugLog } from "./debug-log.js";
import { preview } from "./message-content.js";

type ThreadMetadata = ThreadSummary;
export function sortedThreads(threads: Map<string, ThreadMetadata>) {
  return [...threads.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function ensureKnownThread(input: {
  appServer: CodexAppServerClient | null;
  messagesByThreadId: Map<string, ChatMessage[]>;
  threadId: string;
  threads: Map<string, ThreadMetadata>;
}) {
  const knownThread = input.threads.get(input.threadId);
  if (knownThread) {
    return knownThread;
  }

  if (!input.appServer) {
    return undefined;
  }

  try {
    const appServerThread = await input.appServer.readThread(input.threadId, {
      includeTurns: false,
    });
    const thread = rememberAppServerThread(input.threads, appServerThread);
    return thread;
  } catch {
    return undefined;
  }
}

export function appendMessage(
  messagesByThreadId: Map<string, ChatMessage[]>,
  threadId: string,
  input: Pick<ChatMessage, "role" | "content"> &
    Partial<Pick<ChatMessage, "createdAt" | "details" | "kind" | "state" | "turnId">>,
) {
  const now = input.createdAt ?? new Date().toISOString();
  const message = ChatMessageSchema.parse({
    id: `msg-${crypto.randomUUID()}`,
    threadId,
    role: input.role,
    kind: input.kind,
    content: input.content,
    details: input.details,
    createdAt: now,
    updatedAt: now,
    state: input.state,
    turnId: input.turnId,
  });
  const messages = messagesByThreadId.get(threadId) ?? [];
  messages.push(message);
  messagesByThreadId.set(threadId, messages);
  return message;
}

export function appendMessageWithId(
  messagesByThreadId: Map<string, ChatMessage[]>,
  threadId: string,
  id: string,
  input: Pick<ChatMessage, "role" | "content"> &
    Partial<Pick<ChatMessage, "details" | "kind" | "state" | "turnId">>,
) {
  const now = new Date().toISOString();
  const message = ChatMessageSchema.parse({
    id,
    threadId,
    role: input.role,
    kind: input.kind,
    content: input.content,
    details: input.details,
    createdAt: now,
    updatedAt: now,
    state: input.state,
    turnId: input.turnId,
  });
  const messages = messagesByThreadId.get(threadId) ?? [];
  messages.push(message);
  messagesByThreadId.set(threadId, messages);
  return message;
}

export function upsertAppServerItemMessage(
  messagesByThreadId: Map<string, ChatMessage[]>,
  threadId: string,
  turnId: string | undefined,
  item: AppServerThreadItem,
) {
  const message = mapAppServerItem(threadId, appServerTurnShell(turnId), item);
  if (!message) {
    return undefined;
  }

  const existing = messagesByThreadId.get(threadId)?.some((candidate) => candidate.id === item.id);
  if (existing) {
    return updateMessage(messagesByThreadId, threadId, item.id, message);
  }

  return appendMessageWithId(messagesByThreadId, threadId, item.id, {
    role: message.role,
    kind: message.kind,
    content: message.content,
    details: message.details,
    state: message.state,
    turnId: message.turnId,
  });
}

export function replaceDuplicateInitialUserMessage(
  messagesByThreadId: Map<string, ChatMessage[]>,
  threadId: string,
  turnId: string | undefined,
  item: AppServerThreadItem,
  localMessageId: string,
  prompt: string,
) {
  if (!isDuplicateInitialUserMessage(messagesByThreadId, threadId, item, localMessageId, prompt)) {
    return undefined;
  }
  const message = mapAppServerItem(threadId, appServerTurnShell(turnId), item);
  if (!message) {
    return undefined;
  }
  return replaceMessage(
    messagesByThreadId,
    threadId,
    localMessageId,
    messageWithReplacementDetail(message, localMessageId),
  );
}

export function isDuplicateInitialUserMessage(
  messagesByThreadId: Map<string, ChatMessage[]>,
  threadId: string,
  item: AppServerThreadItem,
  localMessageId: string,
  prompt: string,
) {
  if (item.type !== "userMessage" || !("content" in item) || !Array.isArray(item.content)) {
    return false;
  }

  const localMessage = messagesByThreadId
    .get(threadId)
    ?.find((message) => message.id === localMessageId);
  const skills = appServerUserMessageSkills(item);
  const normalizeContent = (content: string) =>
    stripPromptSkillMentions(normalizeImageMessageContent(content), skills);
  const normalizedPrompt = normalizeContent(prompt);
  return (
    normalizeContent(localMessage?.content ?? "") === normalizedPrompt &&
    normalizeContent(appServerUserMessageText(item)) === normalizedPrompt
  );
}

export function messageWithReplacementDetail(message: ChatMessage, replacesMessageId: string) {
  return ChatMessageSchema.parse({
    ...message,
    details: {
      ...message.details,
      replacesMessageId,
    },
  });
}

export function appendMessageDelta(
  messagesByThreadId: Map<string, ChatMessage[]>,
  threadId: string,
  messageId: string,
  delta: string,
) {
  const existing = messagesByThreadId.get(threadId)?.find((message) => message.id === messageId);
  const normalizedDelta = normalizeStreamDelta(existing?.content ?? "", delta);
  const message = updateMessage(messagesByThreadId, threadId, messageId, {
    content: `${existing?.content ?? ""}${normalizedDelta}`,
    state: "streaming",
  });
  return { delta: normalizedDelta, message };
}

export function normalizeStreamDelta(existingContent: string, incomingDelta: string) {
  if (!existingContent || !incomingDelta.startsWith(existingContent)) {
    return incomingDelta;
  }
  return incomingDelta.slice(existingContent.length);
}

export function markApprovalMessageResolved(
  messagesByThreadId: Map<string, ChatMessage[]>,
  threadId: string,
  messageId: string,
  decision: string,
) {
  const messages = messagesByThreadId.get(threadId) ?? [];
  const message = messages.find((candidate) => candidate.id === messageId);
  if (!message) {
    return;
  }

  updateMessage(messagesByThreadId, threadId, messageId, {
    details: {
      ...message.details,
      approvalDecision: decision,
      approvalResolved: true,
    },
  });
}

export function trimResolvedApprovals(resolvedApprovals: Map<string, ResolvedApproval>) {
  while (resolvedApprovals.size > maxResolvedApprovals) {
    const oldestApprovalId = resolvedApprovals.keys().next().value;
    if (!oldestApprovalId) {
      return;
    }
    resolvedApprovals.delete(oldestApprovalId);
  }
}

export function updateMessage(
  messagesByThreadId: Map<string, ChatMessage[]>,
  threadId: string,
  messageId: string,
  update: Partial<ChatMessage>,
) {
  const messages = messagesByThreadId.get(threadId) ?? [];
  const index = messages.findIndex((message) => message.id === messageId);
  if (index === -1) {
    throw new Error(`Unknown message: ${messageId}`);
  }

  const next = ChatMessageSchema.parse({
    ...messages[index],
    ...update,
    updatedAt: new Date().toISOString(),
  });
  messages[index] = next;
  return next;
}

export function replaceMessage(
  messagesByThreadId: Map<string, ChatMessage[]>,
  threadId: string,
  messageId: string,
  replacement: ChatMessage,
) {
  const messages = messagesByThreadId.get(threadId) ?? [];
  const index = messages.findIndex((message) => message.id === messageId);
  if (index === -1) {
    throw new Error(`Unknown message: ${messageId}`);
  }

  const next = ChatMessageSchema.parse({
    ...replacement,
    updatedAt: new Date().toISOString(),
  });
  messages[index] = next;
  return next;
}

export function replaceLocalThreadId(
  threads: Map<string, ThreadMetadata>,
  messagesByThreadId: Map<string, ChatMessage[]>,
  liveThreads: Map<string, ReturnType<CodexClient["startThread"]>>,
  currentThreadId: string,
  sdkThreadId: string | undefined,
) {
  if (!sdkThreadId || sdkThreadId === currentThreadId) {
    return currentThreadId;
  }

  const metadata = threads.get(currentThreadId);
  const thread = liveThreads.get(currentThreadId);
  const messages = messagesByThreadId.get(currentThreadId) ?? [];
  if (!metadata) {
    return sdkThreadId;
  }

  threads.delete(currentThreadId);
  liveThreads.delete(currentThreadId);
  messagesByThreadId.delete(currentThreadId);
  threads.set(sdkThreadId, { ...metadata, id: sdkThreadId });
  messagesByThreadId.set(
    sdkThreadId,
    messages.map((message) => ({ ...message, threadId: sdkThreadId })),
  );
  if (thread) {
    liveThreads.set(sdkThreadId, thread);
  }

  return sdkThreadId;
}

export function updateThread(
  threads: Map<string, ThreadMetadata>,
  messagesByThreadId: Map<string, ChatMessage[]>,
  threadId: string,
  update: Partial<ThreadMetadata>,
) {
  const existing = threads.get(threadId);
  if (!existing) {
    throw new Error(`Unknown thread: ${threadId}`);
  }

  const messages = messagesByThreadId.get(threadId) ?? [];
  const lastMessage = [...messages].reverse().find((message) => message.role !== "status");
  const activeTurnOrigin =
    update.state && update.state !== "running"
      ? undefined
      : (update.activeTurnOrigin ?? existing.activeTurnOrigin);
  const next = ThreadSummarySchema.parse({
    ...existing,
    ...update,
    activeTurnOrigin,
    messageCount: messages.length,
    lastMessagePreview: lastMessage?.content
      ? preview(lastMessage.content)
      : existing.lastMessagePreview,
    lastActivityAt: lastMessage?.updatedAt ?? lastMessage?.createdAt ?? existing.lastActivityAt,
    updatedAt: new Date().toISOString(),
  });
  threads.set(threadId, next);
  return next;
}

export function titleFromPrompt(prompt: string | undefined) {
  if (!prompt) {
    return undefined;
  }

  const firstLine = prompt.trim().split(/\r?\n/, 1)[0];
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
}

export function maybeReplaceDefaultTitle(currentTitle: string | undefined, prompt: string) {
  return !currentTitle || currentTitle === "New Codex thread"
    ? titleFromPrompt(prompt)
    : currentTitle;
}

export function rememberAppServerThread(
  threads: Map<string, ThreadMetadata>,
  thread: AppServerThread,
) {
  const existingThread = threads.get(thread.id);
  const mappedThread = mapAppServerThread(thread, existingThread?.messageCount);
  const threadWithLocalRuntime = ThreadSummarySchema.parse({
    ...mappedThread,
    activeTurnOrigin:
      mappedThread.state === "running"
        ? (existingThread?.activeTurnOrigin ?? "external")
        : undefined,
    goal: existingThread?.goal ?? mappedThread.goal,
    ...runtimeMetadataFromOptions(existingThread ?? {}),
    syncRuntimeMode: existingThread?.syncRuntimeMode,
    runtimeId: existingThread?.runtimeId,
    runtimeOwner: existingThread?.runtimeOwner,
    liveSyncStatus: existingThread?.liveSyncStatus,
    degradedReason: existingThread?.degradedReason,
    model: existingThread?.model ?? mappedThread.model,
  });
  threads.set(threadWithLocalRuntime.id, threadWithLocalRuntime);
  return threadWithLocalRuntime;
}

export function rememberThreadGoal(
  threads: Map<string, ThreadMetadata>,
  thread: ThreadMetadata,
  goal: ThreadGoal | null,
) {
  const next = ThreadSummarySchema.parse({
    ...thread,
    goal,
  });
  threads.set(next.id, next);
  return next;
}

export function preserveKnownRunningThreadState(thread: ThreadMetadata, wasKnownRunning: boolean) {
  if (!wasKnownRunning || thread.state === "running") {
    return thread;
  }
  return ThreadSummarySchema.parse({
    ...thread,
    state: "running",
  });
}

export function mergeAppServerMessagesWithLocalStatus(
  appMessages: ChatMessage[],
  localMessages: ChatMessage[],
) {
  const appMessageIds = new Set(appMessages.map((message) => message.id));
  const localStatusMessages = localMessages.filter(
    (message) => message.role === "status" && !appMessageIds.has(message.id),
  );
  return [...appMessages, ...localStatusMessages].sort((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  );
}

export function mergeThreadMessagePages(
  incomingMessages: ChatMessage[],
  cachedMessages: ChatMessage[],
) {
  const byId = new Map<string, ChatMessage>();
  for (const message of cachedMessages) {
    byId.set(message.id, message);
  }
  for (const message of incomingMessages) {
    byId.set(message.id, message);
  }
  return dedupeThreadMessages(Array.from(byId.values()));
}

export function dedupeThreadMessages(messages: ChatMessage[]) {
  const byCrossSourceKey = new Map<string, number>();
  const byImageKey = new Map<string, number>();
  const deduped: ChatMessage[] = [];
  const sortedMessages = [...messages].sort((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  );

  for (const message of sortedMessages) {
    const crossSourceKey = crossSourceMessageKey(message);
    const crossSourceIndex = crossSourceKey ? byCrossSourceKey.get(crossSourceKey) : undefined;
    if (crossSourceIndex !== undefined) {
      const existingMessage = deduped[crossSourceIndex];
      if (existingMessage && shouldPreferDuplicateThreadMessage(message, existingMessage)) {
        deduped[crossSourceIndex] = message;
      }
      continue;
    }

    const previous = deduped[deduped.length - 1];
    if (previous && isDuplicateCrossSourceMessage(previous, message)) {
      if (shouldPreferDuplicateThreadMessage(message, previous)) {
        deduped[deduped.length - 1] = message;
      }
      continue;
    }

    const imageKey = userImageMessageKey(message);
    if (!imageKey) {
      if (crossSourceKey) {
        byCrossSourceKey.set(crossSourceKey, deduped.length);
      }
      deduped.push(message);
      continue;
    }

    const existingIndex = byImageKey.get(imageKey);
    if (existingIndex === undefined) {
      byImageKey.set(imageKey, deduped.length);
      if (crossSourceKey) {
        byCrossSourceKey.set(crossSourceKey, deduped.length);
      }
      deduped.push(message);
      continue;
    }

    const existingMessage = deduped[existingIndex];
    if (existingMessage && shouldPreferDuplicateThreadMessage(message, existingMessage)) {
      deduped[existingIndex] = message;
    }
  }

  return deduped;
}

export function crossSourceMessageKey(message: ChatMessage) {
  if (!isSyntheticHistoryMessageId(message.id)) {
    return undefined;
  }
  if (message.role !== "user" && message.role !== "assistant") {
    return undefined;
  }
  return [
    message.threadId,
    message.createdAt.slice(0, 19),
    message.role,
    message.kind,
    message.content,
  ].join("\n");
}

export function isDuplicateCrossSourceMessage(previous: ChatMessage, next: ChatMessage) {
  return (
    previous.id !== next.id &&
    (isSyntheticHistoryMessageId(previous.id) || isSyntheticHistoryMessageId(next.id)) &&
    previous.threadId === next.threadId &&
    previous.role === next.role &&
    previous.kind === next.kind &&
    previous.content === next.content
  );
}

export function isSyntheticHistoryMessageId(id: string) {
  return id.startsWith("msg-") || id.startsWith("rollout:");
}

export function userImageMessageKey(message: ChatMessage) {
  if (message.role !== "user") {
    return undefined;
  }
  const imageUris = imageAttachmentUris(message);
  if (imageUris.length === 0) {
    return undefined;
  }
  return [normalizeImageMessageContent(message.content), ...imageUris].join("\n");
}

export function normalizeImageMessageContent(content: string) {
  return content
    .replace(/\n*Attached image \d+(?: \([^)]+\))?:\n?data:[^;\s]+;base64,[A-Za-z0-9+/=\n\r]+/g, "")
    .replace(/\n*Attached image \d+(?: \([^)]+\))?(?=\n|$)/g, "")
    .trim();
}

export function imageAttachmentUris(message: ChatMessage) {
  const attachments = message.details?.attachments;
  if (!Array.isArray(attachments)) {
    return [];
  }
  return attachments.flatMap((attachment) => {
    if (!attachment || typeof attachment !== "object") {
      return [];
    }
    const url = "url" in attachment ? attachment.url : undefined;
    const path = "path" in attachment ? attachment.path : undefined;
    return [url, path].filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
  });
}

export function shouldPreferDuplicateThreadMessage(candidate: ChatMessage, existing: ChatMessage) {
  if (existing.id.startsWith("rollout") && !candidate.id.startsWith("rollout")) {
    return true;
  }
  if (!existing.id.startsWith("rollout") && candidate.id.startsWith("rollout")) {
    return false;
  }
  if (!existing.turnId && candidate.turnId) {
    return true;
  }
  if (existing.turnId && !candidate.turnId) {
    return false;
  }
  return candidate.content.length < existing.content.length;
}

export function threadDetailResponse(input: {
  messages: ChatMessage[];
  pendingInputRequests: PendingInputRequest[];
  runtimeId?: string;
  snapshotSeq?: number;
  thread: ThreadMetadata;
}) {
  return ThreadDetailResponseSchema.parse({
    thread: input.thread,
    messages: input.messages,
    pendingInputRequests: input.pendingInputRequests,
    runtimeId: input.runtimeId,
    snapshotSeq: input.snapshotSeq,
  });
}

type MessageDetailLookup =
  | {
      found: true;
      value: string;
    }
  | {
      found: false;
    };

export function threadMessageDetailResponse(
  messageId: string,
  field: ThreadMessageDetailField,
  value: string,
) {
  return ThreadMessageDetailResponseSchema.parse({
    field,
    messageId,
    originalLength: value.length,
    value,
  });
}

export function appServerThreadMessageDetail(
  thread: AppServerThread,
  messageId: string,
  field: ThreadMessageDetailField,
): MessageDetailLookup {
  for (const turn of thread.turns ?? []) {
    for (const item of turn.items ?? []) {
      if (item.id !== messageId) {
        continue;
      }
      const value = appServerItemDetailValue(item, field);
      return typeof value === "string" ? { found: true, value } : { found: false };
    }
  }
  return { found: false };
}

export function appServerItemDetailValue(
  item: AppServerThreadItem,
  field: ThreadMessageDetailField,
): string | undefined {
  if (field === "output" && item.type === "commandExecution") {
    return (
      (item as Extract<AppServerThreadItem, { type: "commandExecution" }>).aggregatedOutput ??
      undefined
    );
  }
  if (field === "patch" && item.type === "fileChange") {
    return (item as Extract<AppServerThreadItem, { type: "fileChange" }>).patch ?? undefined;
  }
  return undefined;
}

export function localThreadMessageDetail(
  messages: ChatMessage[],
  messageId: string,
  field: ThreadMessageDetailField,
): MessageDetailLookup {
  const message = messages.find((candidate) => candidate.id === messageId);
  const value = message?.details?.[field];
  return typeof value === "string" ? { found: true, value } : { found: false };
}

export type RuntimeOptionSubset = {
  approvalPolicy?: string;
  collaborationMode?: ThreadCollaborationMode;
  inheritThreadSettings?: boolean;
  model?: string;
  serviceTier?: string;
  reasoningEffort?: string;
  runtimeMode?: RuntimeMode;
  sandboxMode?: string;
};

export type ResolvedApproval = {
  promise: Promise<void>;
};

export const maxResolvedApprovals = 100;

export function runtimeMetadataFromOptions(options: RuntimeOptionSubset): Partial<ThreadMetadata> {
  const runtime = options.runtimeMode ? (resolveRuntimeOptions(options.runtimeMode) ?? {}) : {};
  const approvalPolicy = options.approvalPolicy ?? runtime.approvalPolicy;
  const sandboxMode = options.sandboxMode ?? runtime.sandboxMode;
  return {
    ...(options.model ? { model: options.model } : {}),
    ...(options.serviceTier ? { serviceTier: options.serviceTier } : {}),
    ...(options.runtimeMode ? { runtimeMode: options.runtimeMode } : {}),
    ...(options.collaborationMode ? { collaborationMode: options.collaborationMode } : {}),
    ...(approvalPolicy ? { approvalPolicy: approvalPolicy as ApprovalMode } : {}),
    ...(sandboxMode ? { sandboxMode: sandboxMode as SandboxMode } : {}),
    ...(options.reasoningEffort
      ? { reasoningEffort: options.reasoningEffort as ReasoningEffort }
      : {}),
  };
}

export function resolveRuntimeOptions(
  runtimeMode: RuntimeMode | undefined,
): Parameters<CodexClient["startThread"]>[0] {
  switch (runtimeMode) {
    case "auto":
      return {
        approvalPolicy: "on-failure",
        sandboxMode: "workspace-write",
      };
    case "full-access":
      return {
        approvalPolicy: "never",
        sandboxMode: "danger-full-access",
      };
    case "default":
    case "on-request":
    default:
      return {
        approvalPolicy: "on-request",
        sandboxMode: "workspace-write",
      };
  }
}
