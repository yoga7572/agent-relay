/**
 * App-server turn orchestration: creating threads, running buffered and
 * streamed prompts, resuming/recovering not-loaded threads, queued input
 * bookkeeping, approval/pending-input mapping, and the push-notification
 * observer. Route handlers in app.ts call into here with explicit state.
 */
import { randomUUID } from "node:crypto";

import {
  chatMessageDetailsFromPromptContext,
  normalizePromptContext,
  promptMarkdownWithSkills,
  ThreadSummarySchema,
  type ChatMessage,
  type ErrorResponse,
  type PendingInputRequest,
  type PendingInputRequestQuestion,
  type PromptAttachment,
  type PromptSkill,
  type RunThreadResponse,
  type RuntimeMode,
  type ThreadCollaborationMode,
  type ThreadSummary,
} from "./api-schema.js";
import type {
  AppServerNotification,
  AppServerRequest,
  AppServerThread,
  AppServerThreadItem,
  AppServerTurn,
  AppServerTurnStartParams,
  CodexAppServerClient,
} from "./app-server.js";
import {
  appServerThreadGoalFromParams,
  isApprovalServerRequest,
  isAppServerTurnRunning,
  mapAppServerThread,
  mapAppServerThreadGoal,
  mapAppServerThreadState,
  planContentFromRecord,
  planDetailsFromRecord,
  proposedPlanContent,
  structuredStreamMessage,
} from "./app-server-mapping.js";
import {
  classifyStreamEvent,
  extractStreamText,
  getThreadId,
  stringifyRunResult,
  type CodexClient,
} from "./codex.js";
import { relayDebugLog } from "./debug-log.js";
import { apiError, errorMessage } from "./http-errors.js";
import type { PushNotificationDispatcher, PushNotificationEvent } from "./push-notifications.js";
import {
  appServerCollaborationMode,
  appServerTurnInput,
  buildThreadOptions,
  hasExplicitRunOptions,
  promptForCollaborationMode,
  promptWithAttachmentReferences,
  promptWithAttachments,
  resolveAppServerRuntime,
} from "./run-options.js";
import { closeSseController, sendSse, type SecureSessionHandle } from "./sse.js";
import {
  appendMessage,
  appendMessageDelta,
  appendMessageWithId,
  maybeReplaceDefaultTitle,
  rememberAppServerThread,
  rememberThreadGoal,
  replaceDuplicateInitialUserMessage,
  replaceLocalThreadId,
  runtimeMetadataFromOptions,
  titleFromPrompt,
  updateMessage,
  updateThread,
  upsertAppServerItemMessage,
  type RuntimeOptionSubset,
} from "./thread-store.js";
import { defaultWorkspacePath, firstString, stringArray } from "./workspace-ops.js";

type ThreadMetadata = ThreadSummary;
export type PendingApproval = {
  appServer?: CodexAppServerClient;
  kind:
    | "commandExecution"
    | "fileChange"
    | "permissions"
    | "structuredUserInput"
    | "mcpElicitation";
  messageId?: string;
  method: string;
  questions?: PendingInputRequestQuestion[];
  requestId: number;
  /** Set for external agent-provider approvals (claude/cursor) instead of appServer. */
  resolveExternal?: (
    decision: "approve" | "approve-for-session" | "deny" | "cancel",
    answers?: string[],
  ) => void;
  threadId: string;
  turnId?: string;
};

export type QueuedThreadInput = {
  attachments: PromptAttachment[];
  id: string;
  prompt: string;
  runOptions: {
    model?: string;
    serviceTier?: string;
    approvalPolicy?: string;
    sandboxMode?: string;
    runtimeMode?: RuntimeMode;
    reasoningEffort?: string;
    collaborationMode?: ThreadCollaborationMode;
  };
  skills: PromptSkill[];
  workspacePath: string;
};

export function createThreadRecord(input: {
  codex: CodexClient;
  liveThreads: Map<string, ReturnType<CodexClient["startThread"]>>;
  messagesByThreadId: Map<string, ChatMessage[]>;
  prompt?: string;
  runOptions?: RuntimeOptionSubset;
  threadOptions: Parameters<CodexClient["startThread"]>[0];
  threads: Map<string, ThreadMetadata>;
  title?: string;
}) {
  const now = new Date().toISOString();
  const thread = input.codex.startThread(input.threadOptions);
  const threadId = getThreadId(thread) ?? `local-${crypto.randomUUID()}`;
  const metadata: ThreadMetadata = ThreadSummarySchema.parse({
    id: threadId,
    title: input.title ?? titleFromPrompt(input.prompt) ?? "New Codex thread",
    createdAt: now,
    updatedAt: now,
    state: "idle",
    cwd: input.threadOptions?.workingDirectory,
    messageCount: 0,
    ...(input.prompt || hasExplicitRunOptions(input.runOptions ?? {})
      ? runtimeMetadataFromOptions(input.runOptions ?? {})
      : {}),
  });

  input.threads.set(threadId, metadata);
  input.messagesByThreadId.set(threadId, []);
  input.liveThreads.set(threadId, thread);

  return { threadId };
}

export async function createAppServerThreadRecord(input: {
  appServer: CodexAppServerClient;
  messagesByThreadId: Map<string, ChatMessage[]>;
  options: {
    approvalPolicy?: string;
    collaborationMode?: ThreadCollaborationMode;
    model?: string;
    serviceTier?: string;
    reasoningEffort?: string;
    runtimeMode?: RuntimeMode;
    sandboxMode?: string;
  };
  persistRuntimeOptions?: boolean;
  threads: Map<string, ThreadMetadata>;
  title?: string;
  workspacePath: string;
}) {
  const runtime = resolveAppServerRuntime(input.options, input.workspacePath);
  const thread = await input.appServer.startThread({
    approvalPolicy: runtime.approvalPolicy,
    cwd: input.workspacePath,
    experimentalRawEvents: false,
    model: input.options.model ?? null,
    persistExtendedHistory: true,
    sandbox: runtime.sandbox,
    serviceTier: input.options.serviceTier ?? null,
  });
  const metadata = ThreadSummarySchema.parse({
    ...mapAppServerThread({
      ...thread,
      name: input.title ?? thread.name,
      preview: input.title ?? thread.preview,
    }),
    ...(input.persistRuntimeOptions ? runtimeMetadataFromOptions(input.options) : {}),
  });
  input.threads.set(thread.id, metadata);
  input.messagesByThreadId.set(thread.id, []);
  return { threadId: thread.id };
}

export async function runPromptBuffered(input: {
  attachments: PromptAttachment[];
  codex: CodexClient;
  liveThreads: Map<string, ReturnType<CodexClient["startThread"]>>;
  messagesByThreadId: Map<string, ChatMessage[]>;
  prompt: string;
  runOptions: {
    model?: string;
    serviceTier?: string;
    runtimeMode?: RuntimeMode;
    approvalPolicy?: string;
    sandboxMode?: string;
    reasoningEffort?: string;
    collaborationMode?: ThreadCollaborationMode;
  };
  skills: PromptSkill[];
  threadId: string;
  threadOptions: Parameters<CodexClient["startThread"]>[0];
  threads: Map<string, ThreadMetadata>;
}): Promise<{ status: 200 | 500; body: RunThreadResponse | ErrorResponse }> {
  if (input.skills.length > 0) {
    return {
      status: 500,
      body: apiError("skills_require_app_server", "Skill mentions require the Codex app-server."),
    };
  }
  const displayPrompt = promptWithAttachments(input.prompt, input.attachments);
  const runPrompt = promptWithAttachments(
    promptForCollaborationMode(input.prompt, input.runOptions.collaborationMode),
    input.attachments,
  );
  const userMessage = appendMessage(input.messagesByThreadId, input.threadId, {
    role: "user",
    content: displayPrompt,
    details: chatMessageDetailsFromPromptContext(input),
  });
  updateThread(input.threads, input.messagesByThreadId, input.threadId, {
    state: "running",
    lastPrompt: displayPrompt,
    lastError: undefined,
    title: maybeReplaceDefaultTitle(input.threads.get(input.threadId)?.title, displayPrompt),
    ...runtimeMetadataFromOptions(input.runOptions),
  });

  try {
    const options = buildThreadOptions(input.threadOptions, input.runOptions);
    const thread = hasExplicitRunOptions(input.runOptions)
      ? input.codex.resumeThread(input.threadId, options)
      : (input.liveThreads.get(input.threadId) ??
        input.codex.resumeThread(input.threadId, options));
    input.liveThreads.set(input.threadId, thread);
    const result = stringifyRunResult(await thread.run(runPrompt));
    const planContent =
      input.runOptions.collaborationMode === "plan" ? proposedPlanContent(result) : undefined;
    const actualThreadId = replaceLocalThreadId(
      input.threads,
      input.messagesByThreadId,
      input.liveThreads,
      input.threadId,
      getThreadId(thread),
    );

    const assistantMessage = appendMessage(input.messagesByThreadId, actualThreadId, {
      role: "assistant",
      kind: input.runOptions.collaborationMode === "plan" ? "plan" : undefined,
      content: planContent ?? result,
      details: planContent ? { raw: result } : undefined,
      state: "completed",
    });
    const threadSummary = updateThread(input.threads, input.messagesByThreadId, actualThreadId, {
      state: "completed",
      lastResult: result,
      lastError: undefined,
    });

    return {
      status: 200,
      body: {
        thread: threadSummary,
        messages: [userMessage, assistantMessage],
        result,
      },
    };
  } catch (error) {
    const failed = updateThread(input.threads, input.messagesByThreadId, input.threadId, {
      state: "failed",
      lastError: errorMessage(error),
    });
    appendMessage(input.messagesByThreadId, input.threadId, {
      role: "error",
      content: failed.lastError ?? "Codex run failed.",
      state: "failed",
    });

    return {
      status: 500,
      body: apiError("codex_run_failed", failed.lastError ?? "Codex run failed."),
    };
  }
}

export async function runPromptStreamed(input: {
  activeAppServerTurnIdsByThreadId: Map<string, string>;
  appServer: CodexAppServerClient | null;
  attachments: PromptAttachment[];
  controller: ReadableStreamDefaultController<Uint8Array>;
  codex: CodexClient;
  encoder: TextEncoder;
  liveThreads: Map<string, ReturnType<CodexClient["startThread"]>>;
  messagesByThreadId: Map<string, ChatMessage[]>;
  pendingApprovals: Map<string, PendingApproval>;
  queuedInputsByThreadId: Map<string, QueuedThreadInput[]>;
  prompt: string;
  secureSession?: SecureSessionHandle;
  steeringThreads: Set<string>;
  runOptions: {
    model?: string;
    serviceTier?: string;
    runtimeMode?: RuntimeMode;
    approvalPolicy?: string;
    sandboxMode?: string;
    reasoningEffort?: string;
    collaborationMode?: ThreadCollaborationMode;
  };
  skills: PromptSkill[];
  threadId: string;
  threadOptions: Parameters<CodexClient["startThread"]>[0];
  threads: Map<string, ThreadMetadata>;
}) {
  if (input.appServer) {
    await runAppServerPromptStreamed({
      appServer: input.appServer,
      attachments: input.attachments,
      activeAppServerTurnIdsByThreadId: input.activeAppServerTurnIdsByThreadId,
      controller: input.controller,
      encoder: input.encoder,
      messagesByThreadId: input.messagesByThreadId,
      pendingApprovals: input.pendingApprovals,
      queuedInputsByThreadId: input.queuedInputsByThreadId,
      prompt: input.prompt,
      runOptions: input.runOptions,
      secureSession: input.secureSession,
      skills: input.skills,
      steeringThreads: input.steeringThreads,
      threadId: input.threadId,
      threads: input.threads,
      workspacePath: input.threadOptions?.workingDirectory ?? defaultWorkspacePath,
    });
    return;
  }

  let activeThreadId = input.threadId;
  let assistantMessage: ChatMessage | undefined;

  try {
    if (input.skills.length > 0) {
      throw new Error("Skill mentions require the Codex app-server.");
    }
    const displayPrompt = promptWithAttachments(input.prompt, input.attachments);
    const runPrompt = promptWithAttachments(
      promptForCollaborationMode(input.prompt, input.runOptions.collaborationMode),
      input.attachments,
    );
    const userMessage = appendMessage(input.messagesByThreadId, activeThreadId, {
      role: "user",
      content: displayPrompt,
      details: chatMessageDetailsFromPromptContext(input),
    });
    let threadSummary = updateThread(input.threads, input.messagesByThreadId, activeThreadId, {
      state: "running",
      activeTurnOrigin: "relay",
      lastPrompt: displayPrompt,
      lastError: undefined,
      title: maybeReplaceDefaultTitle(input.threads.get(activeThreadId)?.title, displayPrompt),
      ...runtimeMetadataFromOptions(input.runOptions),
    });
    sendSse(input.controller, input.encoder, input.secureSession, {
      type: "thread.message.created",
      thread: threadSummary,
      message: userMessage,
    });
    sendSse(input.controller, input.encoder, input.secureSession, {
      type: "thread.state.changed",
      thread: threadSummary,
    });

    const options = buildThreadOptions(input.threadOptions, input.runOptions);
    const thread = hasExplicitRunOptions(input.runOptions)
      ? input.codex.resumeThread(activeThreadId, options)
      : (input.liveThreads.get(activeThreadId) ??
        input.codex.resumeThread(activeThreadId, options));
    input.liveThreads.set(activeThreadId, thread);

    if (!thread.runStreamed) {
      const result = stringifyRunResult(await thread.run(runPrompt));
      const planContent =
        input.runOptions.collaborationMode === "plan" ? proposedPlanContent(result) : undefined;
      activeThreadId = replaceLocalThreadId(
        input.threads,
        input.messagesByThreadId,
        input.liveThreads,
        activeThreadId,
        getThreadId(thread),
      );
      assistantMessage = appendMessage(input.messagesByThreadId, activeThreadId, {
        role: "assistant",
        kind: input.runOptions.collaborationMode === "plan" ? "plan" : undefined,
        content: planContent ?? result,
        details: planContent ? { raw: result } : undefined,
        state: "completed",
      });
      threadSummary = updateThread(input.threads, input.messagesByThreadId, activeThreadId, {
        state: "completed",
        lastResult: result,
      });
      sendSse(input.controller, input.encoder, input.secureSession, {
        type: "thread.message.completed",
        thread: threadSummary,
        message: assistantMessage,
      });
      sendSse(input.controller, input.encoder, input.secureSession, {
        type: "thread.state.changed",
        thread: threadSummary,
      });
      return;
    }

    const streamed = await thread.runStreamed(runPrompt);
    activeThreadId = replaceLocalThreadId(
      input.threads,
      input.messagesByThreadId,
      input.liveThreads,
      activeThreadId,
      getThreadId(thread),
    );
    assistantMessage = appendMessage(input.messagesByThreadId, activeThreadId, {
      role: "assistant",
      kind: input.runOptions.collaborationMode === "plan" ? "plan" : undefined,
      content: "",
      state: "streaming",
    });
    threadSummary = updateThread(input.threads, input.messagesByThreadId, activeThreadId, {
      state: "running",
    });
    sendSse(input.controller, input.encoder, input.secureSession, {
      type: "thread.message.created",
      thread: threadSummary,
      message: assistantMessage,
    });

    for await (const event of streamed.events) {
      const kind = classifyStreamEvent(event);
      const text = extractStreamText(event);

      if (kind === "error") {
        throw new Error(text ?? "Codex run failed.");
      }

      if (!text) {
        continue;
      }

      if (kind === "assistant") {
        const assistantPatch = appendMessageDelta(
          input.messagesByThreadId,
          activeThreadId,
          assistantMessage.id,
          text,
        );
        assistantMessage = assistantPatch.message;
        updateThread(input.threads, input.messagesByThreadId, activeThreadId, {
          state: "running",
          lastResult: assistantMessage.content,
        });
        if (assistantPatch.delta) {
          sendSse(input.controller, input.encoder, input.secureSession, {
            type: "thread.message.delta",
            threadId: activeThreadId,
            messageId: assistantMessage.id,
            delta: assistantPatch.delta,
          });
        }
      } else {
        const structured = structuredStreamMessage(kind, event, text);
        const statusMessage = appendMessage(input.messagesByThreadId, activeThreadId, {
          role: kind,
          kind: structured.kind,
          content: structured.content,
          details: structured.details,
          state: "completed",
        });
        threadSummary = updateThread(input.threads, input.messagesByThreadId, activeThreadId, {
          state: "running",
        });
        sendSse(input.controller, input.encoder, input.secureSession, {
          type: "thread.message.created",
          thread: threadSummary,
          message: statusMessage,
        });
      }
    }

    assistantMessage = updateMessage(
      input.messagesByThreadId,
      activeThreadId,
      assistantMessage.id,
      {
        ...(assistantMessage.kind === "plan" && proposedPlanContent(assistantMessage.content)
          ? {
              content: proposedPlanContent(assistantMessage.content),
              details: { raw: assistantMessage.content },
            }
          : {}),
        state: "completed",
      },
    );
    threadSummary = updateThread(input.threads, input.messagesByThreadId, activeThreadId, {
      state: "completed",
      lastResult: assistantMessage.content,
      lastError: undefined,
    });
    sendSse(input.controller, input.encoder, input.secureSession, {
      type: "thread.message.completed",
      thread: threadSummary,
      message: assistantMessage,
    });
    sendSse(input.controller, input.encoder, input.secureSession, {
      type: "thread.state.changed",
      thread: threadSummary,
    });
  } catch (error) {
    input.steeringThreads.delete(activeThreadId);
    const threadSummary = updateThread(input.threads, input.messagesByThreadId, activeThreadId, {
      state: "failed",
      lastError: errorMessage(error),
    });
    const errorBody = apiError("codex_run_failed", threadSummary.lastError ?? "Codex run failed.");
    appendMessage(input.messagesByThreadId, activeThreadId, {
      role: "error",
      content: errorBody.error.message,
      state: "failed",
    });
    sendSse(input.controller, input.encoder, input.secureSession, {
      type: "thread.error",
      thread: threadSummary,
      error: errorBody.error,
    });
  } finally {
    closeSseController(input.controller);
  }
}

export async function startAppServerTurn(
  appServer: CodexAppServerClient,
  threadId: string,
  input: QueuedThreadInput,
) {
  const runtime = resolveAppServerRuntime(input.runOptions, input.workspacePath);
  const params: AppServerTurnStartParams = {
    approvalPolicy: runtime.approvalPolicy,
    collaborationMode: appServerCollaborationMode(input.runOptions),
    cwd: input.workspacePath,
    effort: input.runOptions.reasoningEffort ?? null,
    input: appServerTurnInput(input.prompt, input.attachments, input.skills),
    model: input.runOptions.model ?? null,
    sandboxPolicy: runtime.sandboxPolicy,
    serviceTier: input.runOptions.serviceTier ?? null,
    threadId,
  };

  await resumeAppServerThreadIfNeeded(appServer, threadId, input, runtime);
  try {
    return await appServer.startTurn(params);
  } catch (error) {
    if (!isAppServerThreadNotLoadedError(error)) {
      throw error;
    }
    await resumeAppServerThread(appServer, threadId, input, runtime);
    return appServer.startTurn(params);
  }
}

export async function resumeAppServerThreadIfNeeded(
  appServer: CodexAppServerClient,
  threadId: string,
  input: QueuedThreadInput,
  runtime: ReturnType<typeof resolveAppServerRuntime>,
) {
  if (typeof appServer.readThread !== "function") {
    return;
  }

  let thread: AppServerThread;
  try {
    thread = await appServer.readThread(threadId, { includeTurns: false });
  } catch {
    return;
  }
  if (!isAppServerThreadNotLoaded(thread)) {
    return;
  }
  await resumeAppServerThread(appServer, threadId, input, runtime);
}

export async function resumeAppServerThread(
  appServer: CodexAppServerClient,
  threadId: string,
  input: QueuedThreadInput,
  runtime: ReturnType<typeof resolveAppServerRuntime>,
) {
  if (typeof appServer.resumeThread !== "function") {
    return;
  }
  await appServer.resumeThread({
    approvalPolicy: runtime.approvalPolicy,
    cwd: input.workspacePath,
    excludeTurns: false,
    model: input.runOptions.model ?? null,
    persistExtendedHistory: true,
    sandbox: runtime.sandbox,
    serviceTier: input.runOptions.serviceTier ?? null,
    threadId,
  });
}

export function isAppServerThreadNotLoaded(thread: AppServerThread) {
  const status = thread.status;
  return Boolean(
    status && typeof status === "object" && "type" in status && status.type === "notLoaded",
  );
}

export function latestRunningTurnId(thread: AppServerThread) {
  return [...(thread.turns ?? [])]
    .reverse()
    .find((turn) => mapAppServerThreadState(turn.status) === "running")?.id;
}

export function isAppServerThreadNotLoadedError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("thread not found") || message.includes("not loaded");
}

export function shiftQueuedInput(
  queuedInputsByThreadId: Map<string, QueuedThreadInput[]>,
  threadId: string,
) {
  const queuedInputs = queuedInputsByThreadId.get(threadId);
  const nextInput = queuedInputs?.shift();
  if (!queuedInputs || queuedInputs.length === 0) {
    queuedInputsByThreadId.delete(threadId);
  }
  return nextInput;
}

export function removeQueuedInput(
  queuedInputsByThreadId: Map<string, QueuedThreadInput[]>,
  threadId: string,
  inputId: string,
) {
  const queuedInputs = queuedInputsByThreadId.get(threadId);
  if (!queuedInputs) {
    return undefined;
  }
  const index = queuedInputs.findIndex((input) => input.id === inputId);
  if (index === -1) {
    return undefined;
  }
  const [input] = queuedInputs.splice(index, 1);
  if (queuedInputs.length === 0) {
    queuedInputsByThreadId.delete(threadId);
  }
  return input;
}

export function queuedThreadInputSummary(input: QueuedThreadInput) {
  const context = normalizePromptContext(input);
  return {
    attachments: context.attachments,
    id: input.id,
    prompt: input.prompt,
    skills: context.skills,
  };
}

export async function streamRunningAppServerThread(input: {
  appServer: CodexAppServerClient;
  controller: ReadableStreamDefaultController<Uint8Array>;
  encoder: TextEncoder;
  messagesByThreadId: Map<string, ChatMessage[]>;
  pendingApprovals: Map<string, PendingApproval>;
  secureSession?: SecureSessionHandle;
  threadId: string;
  threads: Map<string, ThreadMetadata>;
}) {
  let activeTurnId: string | undefined;
  let assistantMessageId: string | undefined;
  let observedInputRequest = false;
  let observedTurnActivity = false;
  let producedTurnOutput = false;
  let threadSummary = input.threads.get(input.threadId);

  const cleanupRequestHandler = input.appServer.onRequest((request) => {
    if (!isApprovalServerRequest(request.method)) {
      void input.appServer.rejectRequest(
        request.id,
        -32601,
        `${request.method} is not supported by Agent Relay mobile yet.`,
      );
      return;
    }

    const approval = approvalMessageFromRequest(request);
    if (!approval || approval.threadId !== input.threadId) {
      void input.appServer.rejectRequest(request.id, -32602, "Approval request is malformed.");
      return;
    }

    observedInputRequest = true;

    if (approval.kind === "structuredUserInput") {
      const pending = {
        appServer: input.appServer,
        kind: approval.kind,
        method: request.method,
        questions: approval.questions,
        requestId: request.id,
        threadId: input.threadId,
        turnId: approval.turnId,
      } satisfies PendingApproval;
      input.pendingApprovals.set(approval.approvalId, pending);
      threadSummary = updateThread(input.threads, input.messagesByThreadId, input.threadId, {
        state: "running",
      });
      sendSse(input.controller, input.encoder, input.secureSession, {
        type: "thread.input_request.created",
        thread: threadSummary,
        request: pendingInputRequestFromApproval(approval, input.threadId),
      });
      return;
    }

    const message = appendMessage(input.messagesByThreadId, input.threadId, {
      role: "status",
      kind: "approvalRequest",
      content: approval.content,
      details: approval.details,
      state: "completed",
      turnId: approval.turnId,
    });
    input.pendingApprovals.set(approval.approvalId, {
      appServer: input.appServer,
      kind: approval.kind,
      messageId: message.id,
      method: request.method,
      requestId: request.id,
      threadId: input.threadId,
    });
    threadSummary = updateThread(input.threads, input.messagesByThreadId, input.threadId, {
      state: "running",
    });
    sendSse(input.controller, input.encoder, input.secureSession, {
      type: "thread.message.created",
      thread: threadSummary,
      message,
    });
  });

  let cleanupNotificationHandler = (): void => undefined;
  const completed = new Promise<void>((resolve, reject) => {
    cleanupNotificationHandler = input.appServer.onNotification((notification) => {
      const params = recordParams(notification);
      const notificationThreadId = firstString(params, ["threadId"]);
      if (notificationThreadId && notificationThreadId !== input.threadId) {
        return;
      }

      try {
        switch (notification.method) {
          case "thread/status/changed": {
            const state = mapAppServerThreadState(params?.status);
            if (state !== "running" && observedTurnActivity) {
              return;
            }
            threadSummary = updateThread(input.threads, input.messagesByThreadId, input.threadId, {
              state,
            });
            sendSse(input.controller, input.encoder, input.secureSession, {
              type: "thread.state.changed",
              thread: threadSummary,
            });
            if (state !== "running") {
              cleanupNotificationHandler();
              resolve();
            }
            return;
          }
          case "thread/goal/updated":
          case "thread/goal/cleared": {
            const goal =
              notification.method === "thread/goal/updated"
                ? mapAppServerThreadGoal(appServerThreadGoalFromParams(params))
                : null;
            const currentThreadSummary = threadSummary ?? input.threads.get(input.threadId);
            if (!currentThreadSummary) {
              return;
            }
            threadSummary = rememberThreadGoal(input.threads, currentThreadSummary, goal);
            sendSse(input.controller, input.encoder, input.secureSession, {
              type: "thread.goal.updated",
              thread: threadSummary,
              goal,
            });
            return;
          }
          case "turn/started":
            observedTurnActivity = true;
            activeTurnId = firstString(params, ["turnId"]) ?? turnIdFromParams(params);
            return;
          case "item/started":
          case "item/completed": {
            observedTurnActivity = true;
            const item = params?.item;
            if (!item || typeof item !== "object") {
              return;
            }
            const message = upsertAppServerItemMessage(
              input.messagesByThreadId,
              input.threadId,
              firstString(params, ["turnId"]) ?? activeTurnId,
              item as AppServerThreadItem,
            );
            if (!message) {
              return;
            }
            if (message.role !== "user") {
              producedTurnOutput = true;
            }
            if (message.role === "assistant") {
              assistantMessageId = message.id;
            }
            threadSummary = updateThread(input.threads, input.messagesByThreadId, input.threadId, {
              state: "running",
              lastResult: message.role === "assistant" ? message.content : undefined,
            });
            sendSse(input.controller, input.encoder, input.secureSession, {
              type:
                notification.method === "item/completed" && message.role === "assistant"
                  ? "thread.message.completed"
                  : "thread.message.created",
              thread: threadSummary,
              message,
            });
            return;
          }
          case "item/agentMessage/delta": {
            observedTurnActivity = true;
            const itemId = firstString(params, ["itemId"]);
            const delta = firstString(params, ["delta"]);
            if (!itemId || !delta) {
              return;
            }
            if (!input.messagesByThreadId.get(input.threadId)?.some((item) => item.id === itemId)) {
              appendMessageWithId(input.messagesByThreadId, input.threadId, itemId, {
                role: "assistant",
                content: "",
                state: "streaming",
                turnId: firstString(params, ["turnId"]) ?? activeTurnId,
              });
            }
            assistantMessageId = itemId;
            producedTurnOutput = true;
            const patch = appendMessageDelta(
              input.messagesByThreadId,
              input.threadId,
              itemId,
              delta,
            );
            const message = patch.message;
            updateThread(input.threads, input.messagesByThreadId, input.threadId, {
              state: "running",
              lastResult: message.content,
            });
            if (patch.delta) {
              sendSse(input.controller, input.encoder, input.secureSession, {
                type: "thread.message.delta",
                threadId: input.threadId,
                messageId: itemId,
                delta: patch.delta,
              });
            }
            return;
          }
          case "turn/plan/updated": {
            observedTurnActivity = true;
            producedTurnOutput = true;
            const content = planContentFromRecord(params);
            const message = appendMessage(input.messagesByThreadId, input.threadId, {
              role: "status",
              kind: "plan",
              content: content || "Plan updated",
              details: planDetailsFromRecord(params),
              state: "completed",
              turnId: firstString(params, ["turnId"]) ?? activeTurnId,
            });
            threadSummary = updateThread(input.threads, input.messagesByThreadId, input.threadId, {
              state: "running",
            });
            sendSse(input.controller, input.encoder, input.secureSession, {
              type: "thread.message.created",
              thread: threadSummary,
              message,
            });
            return;
          }
          case "turn/aborted":
          case "turn/cancelled":
          case "turn/completed":
          case "turn/failed": {
            observedTurnActivity = true;
            const state = terminalTurnState(notification.method, params);
            relayDebugLog("app_server.turn.terminal", {
              method: notification.method,
              state,
              threadId: input.threadId,
              turnId: firstString(params, ["turnId"]) ?? activeTurnId,
            });
            if (state === "completed" && !producedTurnOutput && !observedInputRequest) {
              sendEmptyAppServerTurnError({
                activeTurnId,
                controller: input.controller,
                encoder: input.encoder,
                messagesByThreadId: input.messagesByThreadId,
                secureSession: input.secureSession,
                threadId: input.threadId,
                threads: input.threads,
              });
              cleanupNotificationHandler();
              resolve();
              return;
            }
            if (assistantMessageId) {
              const completedMessage = updateMessage(
                input.messagesByThreadId,
                input.threadId,
                assistantMessageId,
                { state: "completed" },
              );
              sendSse(input.controller, input.encoder, input.secureSession, {
                type: "thread.message.completed",
                thread: threadSummary ?? input.threads.get(input.threadId)!,
                message: completedMessage,
              });
            }
            threadSummary = updateThread(input.threads, input.messagesByThreadId, input.threadId, {
              state,
              lastError: state === "failed" ? turnErrorMessage(params) : undefined,
            });
            sendSse(input.controller, input.encoder, input.secureSession, {
              type: "thread.state.changed",
              thread: threadSummary,
            });
            if (state === "failed") {
              const errorBody = apiError(
                "codex_run_failed",
                threadSummary.lastError ?? "Codex turn did not complete.",
              );
              const message = appendMessage(input.messagesByThreadId, input.threadId, {
                role: "error",
                content: errorBody.error.message,
                state: "failed",
                turnId: activeTurnId,
              });
              sendSse(input.controller, input.encoder, input.secureSession, {
                type: "thread.message.created",
                thread: threadSummary,
                message,
              });
              sendSse(input.controller, input.encoder, input.secureSession, {
                type: "thread.error",
                thread: threadSummary,
                error: errorBody.error,
              });
            }
            cleanupNotificationHandler();
            resolve();
            return;
          }
        }
      } catch (error) {
        cleanupNotificationHandler();
        reject(error);
      }
    });
  });

  try {
    const appServerThread = await input.appServer.readThread(input.threadId, {
      includeTurns: false,
    });
    threadSummary = rememberAppServerThread(input.threads, appServerThread);
    sendSse(input.controller, input.encoder, input.secureSession, {
      type: "thread.state.changed",
      thread: threadSummary,
    });
    if (threadSummary.state !== "running") {
      return;
    }
    await completed;
  } catch (error) {
    threadSummary = updateThread(input.threads, input.messagesByThreadId, input.threadId, {
      state: "failed",
      lastError: errorMessage(error),
    });
    sendSse(input.controller, input.encoder, input.secureSession, {
      type: "thread.error",
      thread: threadSummary,
      error: apiError("codex_run_failed", threadSummary.lastError ?? "Codex run failed.").error,
    });
  } finally {
    cleanupRequestHandler();
    cleanupNotificationHandler();
    closeSseController(input.controller);
  }
}

export async function runAppServerPromptStreamed(input: {
  activeAppServerTurnIdsByThreadId: Map<string, string>;
  appServer: CodexAppServerClient;
  attachments: PromptAttachment[];
  controller: ReadableStreamDefaultController<Uint8Array>;
  encoder: TextEncoder;
  messagesByThreadId: Map<string, ChatMessage[]>;
  pendingApprovals: Map<string, PendingApproval>;
  queuedInputsByThreadId: Map<string, QueuedThreadInput[]>;
  prompt: string;
  runOptions: {
    model?: string;
    serviceTier?: string;
    approvalPolicy?: string;
    sandboxMode?: string;
    runtimeMode?: RuntimeMode;
    reasoningEffort?: string;
    collaborationMode?: ThreadCollaborationMode;
  };
  secureSession?: SecureSessionHandle;
  skills: PromptSkill[];
  steeringThreads: Set<string>;
  threadId: string;
  threads: Map<string, ThreadMetadata>;
  workspacePath: string;
}) {
  let activeThreadId = input.threadId;
  let activeTurnId: string | undefined;
  let assistantMessageId: string | undefined;
  let waitingForActiveTurnMessageId: string | undefined;
  const displayPrompt = promptMarkdownWithSkills(
    promptWithAttachmentReferences(input.prompt, input.attachments),
    input.skills,
  );
  const prompt = input.prompt;
  let handedOffToQueuedTurn = false;
  let observedInputRequest = false;
  let producedTurnOutput = false;
  let stopTurnCompletionPoll = (): void => undefined;

  let userMessage = appendMessage(input.messagesByThreadId, activeThreadId, {
    role: "user",
    content: displayPrompt,
    details: chatMessageDetailsFromPromptContext(input),
  });
  let threadSummary = updateThread(input.threads, input.messagesByThreadId, activeThreadId, {
    state: "running",
    activeTurnOrigin: "relay",
    lastPrompt: displayPrompt,
    lastError: undefined,
    title: maybeReplaceDefaultTitle(input.threads.get(activeThreadId)?.title, displayPrompt),
    ...runtimeMetadataFromOptions(input.runOptions),
  });
  sendSse(input.controller, input.encoder, input.secureSession, {
    type: "thread.message.created",
    thread: threadSummary,
    message: userMessage,
  });
  sendSse(input.controller, input.encoder, input.secureSession, {
    type: "thread.state.changed",
    thread: threadSummary,
  });
  debugStream("initial event sent", activeThreadId);

  const cleanupRequestHandler = input.appServer.onRequest((request) => {
    if (!isApprovalServerRequest(request.method)) {
      void input.appServer.rejectRequest(
        request.id,
        -32601,
        `${request.method} is not supported by Agent Relay mobile yet.`,
      );
      return;
    }

    const approval = approvalMessageFromRequest(request);
    if (!approval || approval.threadId !== activeThreadId) {
      void input.appServer.rejectRequest(request.id, -32602, "Approval request is malformed.");
      return;
    }

    observedInputRequest = true;

    if (approval.kind === "structuredUserInput") {
      const pending = {
        appServer: input.appServer,
        kind: approval.kind,
        method: request.method,
        questions: approval.questions,
        requestId: request.id,
        threadId: activeThreadId,
        turnId: approval.turnId,
      } satisfies PendingApproval;
      input.pendingApprovals.set(approval.approvalId, pending);
      threadSummary = updateThread(input.threads, input.messagesByThreadId, activeThreadId, {
        state: "running",
      });
      sendSse(input.controller, input.encoder, input.secureSession, {
        type: "thread.input_request.created",
        thread: threadSummary,
        request: pendingInputRequestFromApproval(approval, activeThreadId),
      });
      return;
    }

    const message = appendMessage(input.messagesByThreadId, activeThreadId, {
      role: "status",
      kind: "approvalRequest",
      content: approval.content,
      details: approval.details,
      state: "completed",
      turnId: approval.turnId,
    });
    input.pendingApprovals.set(approval.approvalId, {
      appServer: input.appServer,
      kind: approval.kind,
      messageId: message.id,
      method: request.method,
      requestId: request.id,
      threadId: activeThreadId,
    });
    threadSummary = updateThread(input.threads, input.messagesByThreadId, activeThreadId, {
      state: "running",
    });
    sendSse(input.controller, input.encoder, input.secureSession, {
      type: "thread.message.created",
      thread: threadSummary,
      message,
    });
  });

  let cleanupNotificationHandler = (): void => undefined;
  let resolveCompleted = (): void => undefined;
  let rejectCompleted = (_error: unknown): void => undefined;
  const finalizedTurnIds = new Set<string>();

  function resetTurnTracking() {
    activeTurnId = undefined;
    assistantMessageId = undefined;
    observedInputRequest = false;
    producedTurnOutput = false;
  }

  function finishTerminalTurn(options: {
    lastError?: string;
    method: string;
    state: "completed" | "failed";
    turnId?: string;
  }) {
    const terminalTurnId = options.turnId ?? activeTurnId;
    if (terminalTurnId && finalizedTurnIds.has(terminalTurnId)) {
      return;
    }
    if (terminalTurnId) {
      finalizedTurnIds.add(terminalTurnId);
      activeTurnId = terminalTurnId;
    }

    relayDebugLog("app_server.turn.terminal", {
      method: options.method,
      state: options.state,
      threadId: activeThreadId,
      turnId: terminalTurnId,
    });
    input.activeAppServerTurnIdsByThreadId.delete(activeThreadId);

    const hasQueuedInput = (input.queuedInputsByThreadId.get(activeThreadId)?.length ?? 0) > 0;
    if (
      options.state === "completed" &&
      !producedTurnOutput &&
      !observedInputRequest &&
      !hasQueuedInput
    ) {
      sendEmptyAppServerTurnError({
        activeTurnId: terminalTurnId,
        controller: input.controller,
        encoder: input.encoder,
        messagesByThreadId: input.messagesByThreadId,
        secureSession: input.secureSession,
        threadId: activeThreadId,
        threads: input.threads,
      });
      input.steeringThreads.delete(activeThreadId);
      cleanupNotificationHandler();
      resolveCompleted();
      return;
    }

    if (assistantMessageId) {
      const completedMessage = updateMessage(
        input.messagesByThreadId,
        activeThreadId,
        assistantMessageId,
        { state: "completed" },
      );
      sendSse(input.controller, input.encoder, input.secureSession, {
        type: "thread.message.completed",
        thread: threadSummary,
        message: completedMessage,
      });
    }

    const nextQueuedInput =
      options.state === "completed"
        ? shiftQueuedInput(input.queuedInputsByThreadId, activeThreadId)
        : undefined;
    threadSummary = updateThread(input.threads, input.messagesByThreadId, activeThreadId, {
      state: nextQueuedInput ? "running" : options.state,
      lastError: nextQueuedInput ? undefined : options.lastError,
      ...(nextQueuedInput
        ? {
            lastPrompt: promptWithAttachmentReferences(
              nextQueuedInput.prompt,
              nextQueuedInput.attachments,
            ),
            ...runtimeMetadataFromOptions(nextQueuedInput.runOptions),
          }
        : {}),
    });
    sendSse(input.controller, input.encoder, input.secureSession, {
      type: "thread.state.changed",
      thread: threadSummary,
    });

    if (options.state === "failed") {
      const errorBody = apiError(
        "codex_run_failed",
        options.lastError ?? "Codex turn did not complete.",
      );
      const message = appendMessage(input.messagesByThreadId, activeThreadId, {
        role: "error",
        content: errorBody.error.message,
        state: "failed",
        turnId: terminalTurnId,
      });
      sendSse(input.controller, input.encoder, input.secureSession, {
        type: "thread.message.created",
        thread: threadSummary,
        message,
      });
      sendSse(input.controller, input.encoder, input.secureSession, {
        type: "thread.error",
        thread: threadSummary,
        error: errorBody.error,
      });
      input.steeringThreads.delete(activeThreadId);
      cleanupNotificationHandler();
      resolveCompleted();
      return;
    }

    if (nextQueuedInput) {
      handedOffToQueuedTurn = true;
      resetTurnTracking();
      input.steeringThreads.add(activeThreadId);
      void startAppServerTurn(input.appServer, activeThreadId, nextQueuedInput)
        .then(processReturnedTurn)
        .catch((error: unknown) => {
          cleanupNotificationHandler();
          rejectCompleted(error);
        });
      return;
    }

    input.steeringThreads.delete(activeThreadId);
    cleanupNotificationHandler();
    resolveCompleted();
  }

  function processReturnedTurn(
    turn: AppServerTurn,
    options: { synthesizeAssistantDelta?: boolean } = {},
  ) {
    if (finalizedTurnIds.has(turn.id)) {
      return;
    }
    activeTurnId = turn.id;
    input.activeAppServerTurnIdsByThreadId.set(activeThreadId, turn.id);
    const turnIsRunning = isAppServerTurnRunning(turn);

    for (const item of turn.items) {
      const canonicalUserMessage = replaceDuplicateInitialUserMessage(
        input.messagesByThreadId,
        activeThreadId,
        turn.id,
        item,
        userMessage.id,
        displayPrompt,
      );
      if (canonicalUserMessage) {
        userMessage = canonicalUserMessage;
        continue;
      }
      const messageAlreadyKnown = input.messagesByThreadId
        .get(activeThreadId)
        ?.some((candidate) => candidate.id === item.id);
      let message = upsertAppServerItemMessage(
        input.messagesByThreadId,
        activeThreadId,
        turn.id,
        item,
      );
      if (!message) {
        continue;
      }
      if (message.role !== "user") {
        producedTurnOutput = true;
      }
      if (
        options.synthesizeAssistantDelta &&
        message.role === "assistant" &&
        !messageAlreadyKnown &&
        message.content
      ) {
        const content = message.content;
        message = updateMessage(input.messagesByThreadId, activeThreadId, message.id, {
          content: "",
          state: "streaming",
        });
        sendSse(input.controller, input.encoder, input.secureSession, {
          type: "thread.message.created",
          thread: threadSummary,
          message,
        });
        const patch = appendMessageDelta(
          input.messagesByThreadId,
          activeThreadId,
          message.id,
          content,
        );
        message = patch.message;
        if (patch.delta) {
          sendSse(input.controller, input.encoder, input.secureSession, {
            type: "thread.message.delta",
            threadId: activeThreadId,
            messageId: message.id,
            delta: patch.delta,
          });
        }
        message = updateMessage(input.messagesByThreadId, activeThreadId, message.id, {
          state: "completed",
        });
      }
      if (message.role === "assistant" && turnIsRunning) {
        assistantMessageId = message.id;
      }
      threadSummary = updateThread(input.threads, input.messagesByThreadId, activeThreadId, {
        state: "running",
        lastResult: message.role === "assistant" ? message.content : undefined,
      });
      sendSse(input.controller, input.encoder, input.secureSession, {
        type: message.role === "assistant" ? "thread.message.completed" : "thread.message.created",
        thread: threadSummary,
        message,
      });
    }

    if (turnIsRunning) {
      return;
    }
    const params = { turn };
    const state = terminalTurnState("turn/completed", params);
    finishTerminalTurn({
      lastError: state === "failed" ? turnErrorMessage(params) : undefined,
      method: "turn/returned",
      state,
      turnId: turn.id,
    });
  }

  const completed = new Promise<void>((resolve, reject) => {
    resolveCompleted = resolve;
    rejectCompleted = reject;
    cleanupNotificationHandler = input.appServer.onNotification((notification) => {
      const params = recordParams(notification);
      const threadId = firstString(params, ["threadId"]);
      if (threadId && threadId !== activeThreadId) {
        return;
      }

      try {
        switch (notification.method) {
          case "thread/status/changed": {
            const status = params?.status;
            const state = mapAppServerThreadState(status);
            if (state !== "running") {
              return;
            }
            threadSummary = updateThread(input.threads, input.messagesByThreadId, activeThreadId, {
              state,
            });
            sendSse(input.controller, input.encoder, input.secureSession, {
              type: "thread.state.changed",
              thread: threadSummary,
            });
            return;
          }
          case "thread/goal/updated":
          case "thread/goal/cleared": {
            const goal =
              notification.method === "thread/goal/updated"
                ? mapAppServerThreadGoal(appServerThreadGoalFromParams(params))
                : null;
            threadSummary = rememberThreadGoal(input.threads, threadSummary, goal);
            sendSse(input.controller, input.encoder, input.secureSession, {
              type: "thread.goal.updated",
              thread: threadSummary,
              goal,
            });
            return;
          }
          case "turn/started":
            activeTurnId = firstString(params, ["turnId"]) ?? turnIdFromParams(params);
            if (activeTurnId) {
              input.activeAppServerTurnIdsByThreadId.set(activeThreadId, activeTurnId);
            }
            return;
          case "item/started":
          case "item/completed": {
            const item = params?.item;
            if (!item || typeof item !== "object") {
              return;
            }
            const canonicalUserMessage = replaceDuplicateInitialUserMessage(
              input.messagesByThreadId,
              activeThreadId,
              firstString(params, ["turnId"]) ?? activeTurnId,
              item as AppServerThreadItem,
              userMessage.id,
              displayPrompt,
            );
            if (canonicalUserMessage) {
              userMessage = canonicalUserMessage;
              return;
            }
            const turnId = firstString(params, ["turnId"]) ?? activeTurnId;
            const message = upsertAppServerItemMessage(
              input.messagesByThreadId,
              activeThreadId,
              turnId,
              item as AppServerThreadItem,
            );
            if (!message) {
              return;
            }
            if (message.role !== "user") {
              producedTurnOutput = true;
            }
            if (message.role === "assistant") {
              assistantMessageId = message.id;
            }
            threadSummary = updateThread(input.threads, input.messagesByThreadId, activeThreadId, {
              state: "running",
              lastResult: message.role === "assistant" ? message.content : undefined,
            });
            sendSse(input.controller, input.encoder, input.secureSession, {
              type:
                notification.method === "item/completed" && message.role === "assistant"
                  ? "thread.message.completed"
                  : "thread.message.created",
              thread: threadSummary,
              message,
            });
            return;
          }
          case "item/agentMessage/delta": {
            const itemId = firstString(params, ["itemId"]);
            const delta = firstString(params, ["delta"]);
            if (!itemId || !delta) {
              return;
            }
            if (!input.messagesByThreadId.get(activeThreadId)?.some((item) => item.id === itemId)) {
              appendMessageWithId(input.messagesByThreadId, activeThreadId, itemId, {
                role: "assistant",
                content: "",
                state: "streaming",
                turnId: firstString(params, ["turnId"]) ?? activeTurnId,
              });
            }
            assistantMessageId = itemId;
            const patch = appendMessageDelta(
              input.messagesByThreadId,
              activeThreadId,
              itemId,
              delta,
            );
            const message = patch.message;
            producedTurnOutput = true;
            updateThread(input.threads, input.messagesByThreadId, activeThreadId, {
              state: "running",
              lastResult: message.content,
            });
            if (patch.delta) {
              sendSse(input.controller, input.encoder, input.secureSession, {
                type: "thread.message.delta",
                threadId: activeThreadId,
                messageId: itemId,
                delta: patch.delta,
              });
            }
            return;
          }
          case "turn/plan/updated": {
            const content = planContentFromRecord(params);
            const message = appendMessage(input.messagesByThreadId, activeThreadId, {
              role: "status",
              kind: "plan",
              content: content || "Plan updated",
              details: planDetailsFromRecord(params),
              state: "completed",
              turnId: firstString(params, ["turnId"]) ?? activeTurnId,
            });
            producedTurnOutput = true;
            threadSummary = updateThread(input.threads, input.messagesByThreadId, activeThreadId, {
              state: "running",
            });
            sendSse(input.controller, input.encoder, input.secureSession, {
              type: "thread.message.created",
              thread: threadSummary,
              message,
            });
            return;
          }
          case "turn/aborted":
          case "turn/cancelled":
          case "turn/completed":
          case "turn/failed": {
            const state = terminalTurnState(notification.method, params);
            const terminalTurnId =
              firstString(params, ["turnId"]) ?? turnIdFromParams(params) ?? activeTurnId;
            finishTerminalTurn({
              lastError: state === "failed" ? turnErrorMessage(params) : undefined,
              method: notification.method,
              state,
              turnId: terminalTurnId,
            });
            return;
          }
        }
      } catch (error) {
        cleanupNotificationHandler();
        reject(error);
      }
    });
  });

  try {
    const isFirstLocalMessage = (input.messagesByThreadId.get(activeThreadId) ?? []).every(
      (message) => message.id === userMessage.id,
    );
    debugStream(
      `wait idle gate first=${isFirstLocalMessage ? "1" : "0"} active=${activeTurnId ?? "none"}`,
      activeThreadId,
    );
    if (activeTurnId) {
      debugStream("wait idle begin", activeThreadId);
      await waitForAppServerThreadIdle({
        appServer: input.appServer,
        onWaiting() {
          if (waitingForActiveTurnMessageId) {
            return;
          }
          const message = appendMessage(input.messagesByThreadId, activeThreadId, {
            role: "status",
            content: "Waiting for the current Codex turn to finish.",
            state: "streaming",
          });
          waitingForActiveTurnMessageId = message.id;
          threadSummary = updateThread(input.threads, input.messagesByThreadId, activeThreadId, {
            state: "running",
          });
          sendSse(input.controller, input.encoder, input.secureSession, {
            type: "thread.message.created",
            thread: threadSummary,
            message,
          });
        },
        onWaitingHeartbeat() {
          threadSummary = updateThread(input.threads, input.messagesByThreadId, activeThreadId, {
            state: "running",
          });
          sendSse(input.controller, input.encoder, input.secureSession, {
            type: "thread.state.changed",
            thread: threadSummary,
          });
        },
        threadId: activeThreadId,
      });
      debugStream("wait idle complete", activeThreadId);
    }
    if (waitingForActiveTurnMessageId) {
      const message = updateMessage(
        input.messagesByThreadId,
        activeThreadId,
        waitingForActiveTurnMessageId,
        { content: "Current Codex turn finished. Starting your reply.", state: "completed" },
      );
      threadSummary = updateThread(input.threads, input.messagesByThreadId, activeThreadId, {
        state: "running",
      });
      sendSse(input.controller, input.encoder, input.secureSession, {
        type: "thread.message.created",
        thread: threadSummary,
        message,
      });
    }
    debugStream("start turn begin", activeThreadId);
    let turn: AppServerTurn;
    try {
      turn = await startAppServerTurn(input.appServer, activeThreadId, {
        attachments: input.attachments,
        id: randomUUID(),
        prompt,
        runOptions: input.runOptions,
        skills: input.skills,
        workspacePath: input.workspacePath,
      });
    } catch (error) {
      if (!isAppServerThreadNotFound(error)) {
        throw error;
      }
      if (
        !canRecoverMissingAppServerThread({
          messagesByThreadId: input.messagesByThreadId,
          threadId: activeThreadId,
          userMessageId: userMessage.id,
        })
      ) {
        throw error;
      }

      debugStream("recover missing thread begin", activeThreadId);
      const recovered = await recoverMissingAppServerThread({
        appServer: input.appServer,
        messagesByThreadId: input.messagesByThreadId,
        prompt,
        runOptions: input.runOptions,
        threadId: activeThreadId,
        threads: input.threads,
        userMessageId: userMessage.id,
        workspacePath: input.workspacePath,
      });
      activeThreadId = recovered.threadId;
      userMessage = recovered.userMessage;
      threadSummary = recovered.threadSummary;
      sendSse(input.controller, input.encoder, input.secureSession, {
        type: "thread.message.created",
        thread: threadSummary,
        message: userMessage,
      });
      turn = await startAppServerTurn(input.appServer, activeThreadId, {
        attachments: input.attachments,
        id: randomUUID(),
        prompt,
        runOptions: input.runOptions,
        skills: input.skills,
        workspacePath: input.workspacePath,
      });
    }
    debugStream("start turn complete", activeThreadId, turn.id);
    processReturnedTurn(turn);
    if (isAppServerTurnRunning(turn)) {
      stopTurnCompletionPoll = pollAppServerTurnCompletion({
        appServer: input.appServer,
        onTerminalTurn(turn) {
          processReturnedTurn(turn, { synthesizeAssistantDelta: true });
        },
        threadId: activeThreadId,
        turnId: turn.id,
      });
    }
    await completed;
  } catch (error) {
    debugStream(`failed ${errorMessage(error)}`, activeThreadId, activeTurnId);
    const threadSummary = updateThread(input.threads, input.messagesByThreadId, activeThreadId, {
      state: "failed",
      lastError: errorMessage(error),
    });
    const errorBody = apiError("codex_run_failed", threadSummary.lastError ?? "Codex run failed.");
    appendMessage(input.messagesByThreadId, activeThreadId, {
      role: "error",
      content: errorBody.error.message,
      state: "failed",
    });
    sendSse(input.controller, input.encoder, input.secureSession, {
      type: "thread.error",
      thread: threadSummary,
      error: errorBody.error,
    });
  } finally {
    stopTurnCompletionPoll();
    cleanupRequestHandler();
    if (!handedOffToQueuedTurn) {
      input.activeAppServerTurnIdsByThreadId.delete(activeThreadId);
      input.steeringThreads.delete(activeThreadId);
    }
    closeSseController(input.controller);
  }
}

function pollAppServerTurnCompletion(input: {
  appServer: CodexAppServerClient;
  onTerminalTurn(turn: AppServerTurn): void;
  threadId: string;
  turnId: string;
}) {
  let stopped = false;
  void (async () => {
    while (!stopped) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (stopped) {
        return;
      }
      try {
        const thread = await input.appServer.readThread(input.threadId, { includeTurns: true });
        if (stopped) {
          return;
        }
        const turn = thread.turns?.find((candidate) => candidate.id === input.turnId);
        if (!turn || isAppServerTurnRunning(turn)) {
          continue;
        }
        relayDebugLog("app_server.turn.recovered_by_poll", {
          threadId: input.threadId,
          turnId: input.turnId,
        });
        input.onTerminalTurn(turn);
        return;
      } catch (error) {
        relayDebugLog("app_server.turn.poll_failed", {
          message: errorMessage(error),
          threadId: input.threadId,
          turnId: input.turnId,
        });
      }
    }
  })();
  return () => {
    stopped = true;
  };
}

export function sendEmptyAppServerTurnError(input: {
  activeTurnId: string | undefined;
  controller: ReadableStreamDefaultController<Uint8Array>;
  encoder: TextEncoder;
  messagesByThreadId: Map<string, ChatMessage[]>;
  secureSession?: SecureSessionHandle;
  threadId: string;
  threads: Map<string, ThreadMetadata>;
}) {
  const message = appendMessage(input.messagesByThreadId, input.threadId, {
    role: "error",
    content: "Codex finished this turn without returning a plan or response.",
    state: "failed",
    turnId: input.activeTurnId,
  });
  const threadSummary = updateThread(input.threads, input.messagesByThreadId, input.threadId, {
    state: "failed",
    lastError: message.content,
  });
  sendSse(input.controller, input.encoder, input.secureSession, {
    type: "thread.message.created",
    thread: threadSummary,
    message,
  });
  sendSse(input.controller, input.encoder, input.secureSession, {
    type: "thread.error",
    thread: threadSummary,
    error: apiError("codex_empty_response", message.content).error,
  });
}

export function debugStream(message: string, threadId: string, turnId?: string) {
  relayDebugLog("thread.stream.debug", { message, threadId, turnId });
}

export function debugReason(reason: unknown) {
  if (reason instanceof Error) {
    return { message: reason.message, name: reason.name };
  }
  if (typeof reason === "string") {
    return reason;
  }
  if (reason === undefined || reason === null) {
    return reason;
  }
  try {
    return JSON.stringify(reason);
  } catch {
    return String(reason);
  }
}

export async function waitForAppServerThreadIdle(input: {
  appServer: CodexAppServerClient;
  onWaiting: () => void;
  onWaitingHeartbeat: () => void;
  threadId: string;
}) {
  if (typeof input.appServer.readThread !== "function") {
    return;
  }

  const waitStartedAt = Date.now();
  let hasWaited = false;
  for (;;) {
    let thread: AppServerThread | undefined;
    try {
      thread = await input.appServer.readThread(input.threadId, { includeTurns: false });
    } catch (error) {
      if (isUnmaterializedAppServerThreadError(error)) {
        return;
      }
      throw error;
    }
    if (!thread) {
      return;
    }
    if (mapAppServerThreadState(thread.status) !== "running") {
      return;
    }

    if (hasWaited) {
      input.onWaitingHeartbeat();
    } else {
      input.onWaiting();
      hasWaited = true;
    }

    if (Date.now() - waitStartedAt > 10 * 60 * 1000) {
      throw new Error("Timed out waiting for the current Codex turn to finish.");
    }

    await delay(1500);
  }
}

export function isUnmaterializedAppServerThreadError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("not materialized yet") ||
    message.includes("includeTurns is unavailable before first user message")
  );
}

export function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export async function recoverMissingAppServerThread(input: {
  appServer: CodexAppServerClient;
  messagesByThreadId: Map<string, ChatMessage[]>;
  prompt: string;
  runOptions: {
    approvalPolicy?: string;
    model?: string;
    serviceTier?: string;
    reasoningEffort?: string;
    runtimeMode?: RuntimeMode;
    sandboxMode?: string;
  };
  threadId: string;
  threads: Map<string, ThreadMetadata>;
  userMessageId: string;
  workspacePath: string;
}) {
  const previousThread = input.threads.get(input.threadId);
  const previousMessages = input.messagesByThreadId.get(input.threadId) ?? [];
  const runtime = resolveAppServerRuntime(input.runOptions, input.workspacePath);
  const thread = await input.appServer.startThread({
    approvalPolicy: runtime.approvalPolicy,
    cwd: input.workspacePath,
    experimentalRawEvents: false,
    model: input.runOptions.model ?? null,
    persistExtendedHistory: true,
    sandbox: runtime.sandbox,
    serviceTier: input.runOptions.serviceTier ?? null,
  });
  const recoveredThread = mapAppServerThread({
    ...thread,
    name:
      maybeReplaceDefaultTitle(previousThread?.title, input.prompt) ??
      previousThread?.title ??
      thread.name,
    preview: input.prompt,
  });
  input.threads.delete(input.threadId);
  input.messagesByThreadId.delete(input.threadId);
  input.threads.set(thread.id, {
    ...recoveredThread,
    state: "running",
    lastPrompt: input.prompt,
    lastError: undefined,
    ...runtimeMetadataFromOptions(input.runOptions),
  });
  const recoveredMessages = previousMessages.map((message) => ({
    ...message,
    threadId: thread.id,
  }));
  input.messagesByThreadId.set(thread.id, recoveredMessages);

  const userMessage =
    recoveredMessages.find((message) => message.id === input.userMessageId) ??
    appendMessage(input.messagesByThreadId, thread.id, {
      role: "user",
      content: input.prompt,
    });
  const threadSummary = updateThread(input.threads, input.messagesByThreadId, thread.id, {
    state: "running",
    lastPrompt: input.prompt,
    lastError: undefined,
    ...runtimeMetadataFromOptions(input.runOptions),
  });

  return { threadId: thread.id, threadSummary, userMessage };
}

export function isAppServerThreadNotFound(error: unknown) {
  return errorMessage(error).toLowerCase().includes("thread not found");
}

export function canRecoverMissingAppServerThread(input: {
  messagesByThreadId: Map<string, ChatMessage[]>;
  threadId: string;
  userMessageId: string;
}) {
  const messages = input.messagesByThreadId.get(input.threadId) ?? [];
  const latestUserMessage = [...messages].reverse().find((message) => message.role === "user");
  return latestUserMessage?.id === input.userMessageId;
}

export function observeAppServerPushNotifications(
  appServer: CodexAppServerClient,
  dispatcher: PushNotificationDispatcher,
) {
  const dispatchedEventIds = new Set<string>();
  const classifyTerminalPush = createAppServerTerminalPushClassifier();
  const rememberEventId = (eventId: string) => {
    if (dispatchedEventIds.size >= 1000) {
      dispatchedEventIds.clear();
    }
    dispatchedEventIds.add(eventId);
  };
  const dispatch = (event: PushNotificationEvent, eventId: string) => {
    if (dispatchedEventIds.has(eventId)) {
      return;
    }
    rememberEventId(eventId);
    void dispatcher.dispatch(event).catch((error) => {
      relayDebugLog("push_notification.dispatch_failed", {
        error: errorMessage(error),
        intent: event.intent,
        threadId: event.threadId,
        turnId: event.turnId,
      });
    });
  };

  appServer.onNotification((notification) => {
    const { event, suppress } = classifyTerminalPush(notification);
    if (!event) {
      return;
    }
    const eventId = terminalPushNotificationEventId(event);
    if (suppress) {
      rememberEventId(eventId);
      return;
    }
    dispatch(event, eventId);
  });

  appServer.onRequest((request) => {
    const event = pushNotificationEventFromApprovalRequest(request);
    if (!event) {
      return;
    }
    dispatch(event, `${event.intent}:${event.threadId}:${event.turnId ?? ""}:${request.id}`);
  });
}

export function createAppServerTerminalPushClassifier() {
  const subagentThreadIds = new Set<string>();
  const suppressedTerminalEventIds = new Set<string>();
  return (notification: AppServerNotification) => {
    rememberSubagentThreadIds(notification, subagentThreadIds);
    const event = pushNotificationEventFromTerminalNotification(notification);
    if (!event) {
      return { event, suppress: false };
    }
    const eventId = terminalPushNotificationEventId(event);
    if (suppressedTerminalEventIds.has(eventId)) {
      return { event, suppress: true };
    }
    const suppress = subagentThreadIds.delete(event.threadId);
    if (suppress) {
      if (suppressedTerminalEventIds.size >= 1000) {
        const oldest = suppressedTerminalEventIds.values().next().value;
        if (oldest) {
          suppressedTerminalEventIds.delete(oldest);
        }
      }
      suppressedTerminalEventIds.add(eventId);
    }
    return {
      event,
      suppress,
    };
  };
}

function terminalPushNotificationEventId(event: PushNotificationEvent) {
  return `${event.intent}:${event.threadId}:${event.turnId ?? ""}`;
}

function rememberSubagentThreadIds(
  notification: AppServerNotification,
  subagentThreadIds: Set<string>,
) {
  const item = recordParams(notification)?.item;
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return;
  }
  const record = item as Record<string, unknown>;
  if (
    record.type !== "collabAgentToolCall" ||
    !["spawnAgent", "sendInput", "resumeAgent"].includes(String(record.tool))
  ) {
    return;
  }

  for (const threadId of stringArray(record.receiverThreadIds)) {
    subagentThreadIds.add(threadId);
  }
}

export function pushNotificationEventFromTerminalNotification(notification: AppServerNotification) {
  if (notification.method !== "turn/completed" && notification.method !== "turn/failed") {
    return undefined;
  }
  const params = recordParams(notification);
  const status = turnStatus(params);
  if (
    status === "aborted" ||
    status === "cancelled" ||
    status === "canceled" ||
    status === "interrupted"
  ) {
    return undefined;
  }
  const threadId = firstString(params, ["threadId", "conversationId"]);
  if (!threadId) {
    return undefined;
  }
  return {
    intent: "turn_terminal" as const,
    threadId,
    turnId: firstString(params, ["turnId"]) ?? turnIdFromParams(params),
  };
}

export function pushNotificationEventFromApprovalRequest(request: AppServerRequest) {
  if (!isApprovalServerRequest(request.method)) {
    return undefined;
  }
  const approval = approvalMessageFromRequest(request);
  if (!approval) {
    return undefined;
  }
  return {
    intent: "action_required" as const,
    threadId: approval.threadId,
    turnId: approval.turnId,
  };
}

export function approvalMessageFromRequest(request: AppServerRequest) {
  const params = recordParams(request);
  const threadId = firstString(params, ["threadId", "conversationId"]);
  const turnId = firstString(params, ["turnId"]) ?? undefined;
  if (!threadId) {
    return undefined;
  }

  const approvalId = `approval-${request.id}`;
  switch (request.method) {
    case "item/commandExecution/requestApproval": {
      const command = firstString(params, ["command"]) ?? "Command execution";
      return {
        approvalId,
        content: command,
        details: {
          approvalId,
          approvalKind: "commandExecution",
          command,
          cwd: firstString(params, ["cwd"]),
          reason: firstString(params, ["reason"]),
          availableDecisions: Array.isArray(params?.availableDecisions)
            ? params.availableDecisions
            : undefined,
        },
        kind: "commandExecution" as const,
        threadId,
        turnId,
      };
    }
    case "execCommandApproval": {
      const command = stringArray(params?.command).join(" ") || "Command execution";
      return {
        approvalId,
        content: command,
        details: {
          approvalId,
          approvalKind: "commandExecution",
          command,
          cwd: firstString(params, ["cwd"]),
          reason: firstString(params, ["reason"]),
        },
        kind: "commandExecution" as const,
        threadId,
        turnId,
      };
    }
    case "item/fileChange/requestApproval":
      return {
        approvalId,
        content: firstString(params, ["reason"]) ?? "Approve file changes",
        details: {
          approvalId,
          approvalKind: "fileChange",
          grantRoot: firstString(params, ["grantRoot"]),
          reason: firstString(params, ["reason"]),
        },
        kind: "fileChange" as const,
        threadId,
        turnId,
      };
    case "applyPatchApproval":
      return {
        approvalId,
        content: firstString(params, ["reason"]) ?? "Approve file changes",
        details: {
          approvalId,
          approvalKind: "fileChange",
          changes: params?.fileChanges,
          reason: firstString(params, ["reason"]),
        },
        kind: "fileChange" as const,
        threadId,
        turnId,
      };
    case "item/permissions/requestApproval":
      return {
        approvalId,
        content: firstString(params, ["reason"]) ?? "Approve additional permissions",
        details: {
          approvalId,
          approvalKind: "permissions",
          cwd: firstString(params, ["cwd"]),
          permissions: params?.permissions,
          reason: firstString(params, ["reason"]),
        },
        kind: "permissions" as const,
        threadId,
        turnId,
      };
    case "item/tool/requestUserInput":
      const questions = pendingInputQuestions(params?.questions);
      return {
        approvalId,
        content: "Input requested",
        details: {
          approvalId,
          approvalKind: "structuredUserInput",
          questions,
        },
        kind: "structuredUserInput" as const,
        questions,
        threadId,
        turnId,
      };
    case "mcpServer/elicitation/request":
      return {
        approvalId,
        content: firstString(params, ["message"]) ?? "MCP input requested",
        details: {
          approvalId,
          approvalKind: "mcpElicitation",
          message: firstString(params, ["message"]),
          mode: firstString(params, ["mode"]),
          serverName: firstString(params, ["serverName"]),
          url: firstString(params, ["url"]),
        },
        kind: "mcpElicitation" as const,
        threadId,
        turnId,
      };
    default:
      return undefined;
  }
}

export function pendingInputQuestions(value: unknown): PendingInputRequestQuestion[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((question, index) => {
    if (!question || typeof question !== "object") {
      return [];
    }
    const record = question as Record<string, unknown>;
    const questionText =
      typeof record.question === "string" && record.question.trim()
        ? record.question.trim()
        : undefined;
    if (!questionText) {
      return [];
    }
    return [
      {
        header: typeof record.header === "string" ? record.header : undefined,
        id:
          typeof record.id === "string" && record.id.trim()
            ? record.id.trim()
            : `question_${index + 1}`,
        options: pendingInputOptions(record.options),
        question: questionText,
      },
    ];
  });
}

export function pendingInputOptions(value: unknown) {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const options = value.flatMap((option) => {
    if (!option || typeof option !== "object") {
      return [];
    }
    const record = option as Record<string, unknown>;
    const label =
      typeof record.label === "string" && record.label.trim() ? record.label.trim() : "";
    if (!label) {
      return [];
    }
    return [
      {
        description:
          typeof record.description === "string" && record.description.trim()
            ? record.description.trim()
            : undefined,
        label,
      },
    ];
  });
  return options.length > 0 ? options : undefined;
}

export function pendingInputRequestFromApproval(
  approval: {
    approvalId: string;
    questions?: PendingInputRequestQuestion[];
    turnId?: string;
  },
  threadId: string,
): PendingInputRequest {
  return {
    id: approval.approvalId,
    questions: approval.questions ?? [],
    threadId,
    turnId: approval.turnId,
  };
}

export function pendingInputRequestsForThread(
  pendingApprovals: Map<string, PendingApproval>,
  threadId: string,
) {
  return Array.from(pendingApprovals.entries()).flatMap(([approvalId, pending]) => {
    if (pending.kind !== "structuredUserInput" || pending.threadId !== threadId) {
      return [];
    }
    return [
      {
        id: approvalId,
        questions: pending.questions ?? [],
        threadId,
        turnId: pending.turnId,
      },
    ];
  });
}

export function structuredUserInputResponse(
  questions: PendingInputRequestQuestion[],
  decision: "approve" | "approve-for-session" | "deny" | "cancel",
  answers: string[],
) {
  if (decision !== "approve" && decision !== "approve-for-session") {
    return { answers: {} };
  }

  return {
    answers: Object.fromEntries(
      questions.map((question, index) => {
        const answer = answers[index]?.trim();
        return [question.id, { answers: answer ? [answer] : [] }];
      }),
    ),
  };
}

export async function resolveAppServerRequest(
  pending: PendingApproval,
  decision: "approve" | "approve-for-session" | "deny" | "cancel",
  answers: string[],
) {
  if (pending.resolveExternal) {
    pending.resolveExternal(decision, answers);
    return;
  }
  if (!pending.appServer) {
    throw new Error("Approval request has no backing app-server client.");
  }
  switch (pending.kind) {
    case "commandExecution":
      await pending.appServer.respondToRequest(pending.requestId, {
        decision:
          pending.method === "execCommandApproval"
            ? legacyApprovalDecision(decision)
            : commandApprovalDecision(decision),
      });
      return;
    case "fileChange":
      await pending.appServer.respondToRequest(pending.requestId, {
        decision:
          pending.method === "applyPatchApproval"
            ? legacyApprovalDecision(decision)
            : fileChangeApprovalDecision(decision),
      });
      return;
    case "permissions":
      await pending.appServer.respondToRequest(pending.requestId, {
        permissions: decision === "approve" || decision === "approve-for-session" ? {} : {},
        scope: decision === "approve-for-session" ? "session" : "turn",
        strictAutoReview: decision === "deny" || decision === "cancel",
      });
      return;
    case "structuredUserInput":
      await pending.appServer.respondToRequest(
        pending.requestId,
        structuredUserInputResponse(pending.questions ?? [], decision, answers),
      );
      return;
    case "mcpElicitation":
      await pending.appServer.respondToRequest(pending.requestId, {
        action: decision === "approve" || decision === "approve-for-session" ? "accept" : "decline",
        content: answers.length > 0 ? { answers } : null,
        _meta: null,
      });
      return;
  }
}

export function legacyApprovalDecision(decision: string) {
  switch (decision) {
    case "approve":
      return "approved";
    case "approve-for-session":
      return "approved_for_session";
    case "cancel":
      return "abort";
    case "deny":
    default:
      return "denied";
  }
}

export function commandApprovalDecision(decision: string) {
  switch (decision) {
    case "approve":
      return "accept";
    case "approve-for-session":
      return "acceptForSession";
    case "cancel":
      return "cancel";
    case "deny":
    default:
      return "decline";
  }
}

export function fileChangeApprovalDecision(decision: string) {
  switch (decision) {
    case "approve":
      return "accept";
    case "approve-for-session":
      return "acceptForSession";
    case "cancel":
      return "cancel";
    case "deny":
    default:
      return "decline";
  }
}

export function recordParams(
  message: { params?: unknown } | AppServerNotification | AppServerRequest,
) {
  return message.params && typeof message.params === "object"
    ? (message.params as Record<string, unknown>)
    : undefined;
}

export function turnIdFromParams(params: Record<string, unknown> | undefined) {
  const turn = params?.turn;
  return turn && typeof turn === "object"
    ? firstString(turn as Record<string, unknown>, ["id"])
    : undefined;
}

export function turnStatus(params: Record<string, unknown> | undefined) {
  if (typeof params?.status === "string") {
    return params.status;
  }
  const turn = params?.turn;
  if (turn && typeof turn === "object") {
    const status = (turn as Record<string, unknown>).status;
    return typeof status === "string" ? status : undefined;
  }
  return undefined;
}

export function terminalTurnState(method: string, params: Record<string, unknown> | undefined) {
  const status = turnStatus(params);
  if (
    method === "turn/aborted" ||
    method === "turn/cancelled" ||
    method === "turn/failed" ||
    status === "aborted" ||
    status === "cancelled" ||
    status === "canceled" ||
    status === "failed" ||
    status === "interrupted"
  ) {
    return "failed" as const;
  }
  return "completed" as const;
}

export function turnErrorMessage(params: Record<string, unknown> | undefined) {
  const message = firstString(params, ["message", "reason", "lastError"]);
  if (message) {
    return message;
  }
  const directError = params?.error;
  if (typeof directError === "string" && directError.trim()) {
    return directError;
  }
  if (directError && typeof directError === "object") {
    const directErrorMessage = firstString(directError as Record<string, unknown>, [
      "message",
      "reason",
    ]);
    if (directErrorMessage) {
      return directErrorMessage;
    }
  }
  const turn = params?.turn;
  if (!turn || typeof turn !== "object") {
    return undefined;
  }
  const error = (turn as Record<string, unknown>).error;
  return error && typeof error === "object"
    ? firstString(error as Record<string, unknown>, ["message"])
    : undefined;
}
