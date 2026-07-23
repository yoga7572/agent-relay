import {
  ArchiveThreadResponseSchema,
  ChatMessageSchema,
  CheckoutWorkspaceBranchRequestSchema,
  CommitPushWorkspaceRequestSchema,
  CreateWorkspaceWorktreeRequestSchema,
  CreateWorkspaceWorktreeResponseSchema,
  CodexAppsListResponseSchema,
  CodexPluginDetailResponseSchema,
  CodexPluginListResponseSchema,
  CodexPluginMutationResponseSchema,
  CodexPluginRequestSchema,
  CreateThreadRequestSchema,
  CreateThreadResponseSchema,
  DeleteThreadResponseSchema,
  EncryptedPayloadSchema,
  FileAttachmentUploadResponseSchema,
  ForkThreadRequestSchema,
  ImageAttachmentUploadResponseSchema,
  InterruptThreadRunResponseSchema,
  ListModelsResponseSchema,
  ListQueuedThreadInputsResponseSchema,
  ListSkillsResponseSchema,
  ListThreadsResponseSchema,
  ListWorkspaceFilesResponseSchema,
  ListWorkspaceDirectoriesResponseSchema,
  ListWorkspaceWorktreesResponseSchema,
  PairRequestSchema,
  PairResponseSchema,
  PushNotificationSettingsResponseSchema,
  QueuedThreadInputSchema,
  QueuedThreadInputActionResponseSchema,
  RateLimitsResponseSchema,
  KnownReasoningEffortSchema,
  ReasoningEffortSchema,
  RenameThreadRequestSchema,
  RemoveWorkspaceWorktreeRequestSchema,
  ReviewThreadRequestSchema,
  ReviewThreadResponseSchema,
  ResolveApprovalRequestSchema,
  ResolveApprovalResponseSchema,
  RunThreadRequestSchema,
  RuntimePreferencesResponseSchema,
  RegisterPushNotificationRequestSchema,
  ProviderDoctorResponseSchema,
  PruneWorkspaceWorktreesRequestSchema,
  StatusResponseSchema,
  StreamThreadRunEventSchema,
  StreamThreadRunRequestSchema,
  SubmitThreadInputResponseSchema,
  ThreadContextWindowResponseSchema,
  ThreadDetailResponseSchema,
  ThreadGoalResponseSchema,
  ThreadGoalSchema,
  ThreadGoalStatusSchema,
  ThreadMessageDetailFieldSchema,
  ThreadMessageDetailResponseSchema,
  ThreadMutationResponseSchema,
  ThreadPresenceHeartbeatRequestSchema,
  ThreadPresenceRemoveRequestSchema,
  ThreadPresenceResponseSchema,
  ThreadSummarySchema,
  UpdateThreadGoalRequestSchema,
  UpdateWorkspaceFileContentRequestSchema,
  UpdateRuntimePreferencesRequestSchema,
  VersionResponseSchema,
  WorkspaceFileContentResponseSchema,
  WorkspaceChangesResponseSchema,
  WorkspaceGitActionResponseSchema,
  WorkspaceWorktreeMutationResponseSchema,
  WorkspaceTerminalInputRequestSchema,
  WorkspaceTerminalOutputResponseSchema,
  WorkspaceTerminalResizeRequestSchema,
  WorkspaceTerminalSessionResponseSchema,
  WorkspaceTerminalStartRequestSchema,
  WorkspaceTailscaleServeRequestSchema,
  WorkspaceTailscaleServeResponseSchema,
  apiPaths,
  chatMessageDetailsFromPromptContext,
  createOpenApiDocument,
  normalizePromptContext,
  promptMarkdownWithSkills,
  stripPromptSkillMentions,
  type ApprovalMode,
  type ArchiveThreadResponse,
  type ChatMessage,
  type CreateThreadResponse,
  type DesktopSyncRuntimeMode,
  type ErrorResponse,
  type FileAttachmentUploadResponse,
  type ImageAttachmentUploadResponse,
  type ListThreadsResponse,
  type ListWorkspaceFilesResponse,
  type ListWorkspaceDirectoriesResponse,
  type PairResponse,
  type PendingInputRequest,
  type PendingInputRequestQuestion,
  type PromptAttachment,
  type PromptSkill,
  type ReasoningEffort,
  type RunThreadResponse,
  type RuntimeMode,
  type RuntimePreferences,
  type SandboxMode,
  type ProviderDoctorResponse,
  type StatusResponse,
  type StreamThreadRunEvent,
  type SubmitThreadInputResponse,
  type ThreadCollaborationMode,
  type ThreadGoal,
  type ThreadMessageDetailField,
  type ThreadRuntimeOwner,
  type ThreadSummary,
  type UpdateThreadGoalRequest,
  type UpdateWorkspaceFileContentRequest,
  type VersionResponse,
  type WebPreviewTarget,
  type WorkspaceFileContentResponse,
  type WorkspaceGitActionResponse,
  type WorkspaceTailscaleServeResponse,
  type WorkspaceTerminalOutputResponse,
  type WorkspaceTerminalSessionResponse,
} from "./api-schema.js";
import {
  openRepository,
  type DeltaType,
  type Diff,
  type DiffDelta,
  type Repository,
  type Status,
  type StatusEntry,
} from "es-git";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { mkdir, open, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, hostname } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as pty from "@lydell/node-pty";
import { z } from "zod";

import {
  CodexAppServerClient,
  type AppServerModel,
  type AppServerNotification,
  type AppServerRateLimits,
  type AppServerRequest,
  type AppServerThread,
  type AppServerThreadGoal,
  type AppServerThreadItem,
  type AppServerTurn,
  type AppServerTurnStartParams,
  type AppServerUserInput,
} from "./app-server.js";
import { AppServerThreadSubscriptionManager } from "./app-server-thread-subscriptions.js";
import {
  classifyStreamEvent,
  createCodexClient,
  extractStreamText,
  getThreadId,
  stringifyRunResult,
  type CodexClient,
} from "./codex.js";
import { readLatestContextWindowUsage } from "./context-window.js";
import { codexRelayDataPath } from "./paths.js";
import { relayDebugLog } from "./debug-log.js";
import type { PairingSessionStore } from "./pairing-store.js";
import {
  createExpoPushNotificationSender,
  createPushNotificationDispatcher,
  type PushNotificationDispatcher,
  type PushNotificationEvent,
  type PushNotificationSender,
} from "./push-notifications.js";
import {
  createMemoryRuntimePreferencesStore,
  type RuntimePreferencesStore,
} from "./preferences-store.js";
import { runProviderDoctor } from "./provider-doctor.js";
import {
  createSecurePairing,
  decryptFromMobile,
  encryptForMobile,
  type SecureSession,
  type ServerIdentity,
} from "./secure-transport.js";
import { listAvailableSkills } from "./skill-discovery.js";
import {
  startTailscaleServeForPreviewUrl,
  TailscaleServeInvalidUrlError,
} from "./tailscale-serve.js";
import { resolveWorkspaceTerminalShell } from "./workspace-terminal-shell.js";
import { ClaudeProvider } from "./agent-providers/claude.js";
import { CursorProvider } from "./agent-providers/cursor.js";
import { cleanUserTitleText } from "./agent-providers/session-files.js";
import {
  parsePrefixedThreadId,
  prefixedThreadId,
  type AgentProvider,
  type ExternalAgentProviderName,
  type ProviderThreadHistory,
} from "./agent-providers/types.js";
import {
  closeWorkspaceTerminalSession,
  createWorkspaceTerminalSession,
  createGitWorktree,
  currentGitBranch,
  defaultWorkspacePath,
  firstNumber,
  firstString,
  git,
  listWorkspaceFiles,
  listGitWorktrees,
  localGitBranchExists,
  normalizeFileChanges,
  normalizeWorkspaceDirectoryPath,
  parentWorkspaceDirectory,
  pruneGitWorktrees,
  readWorkspaceChanges,
  readWorkspaceFileContent,
  removeGitWorktree,
  stringArray,
  subscribeWorkspaceTerminalOutput,
  updateWorkspaceFileContent,
  workspaceTerminalOutputResponse,
  GitWorktreeRemovalBlockedError,
  type WorkspaceTerminalSession,
} from "./workspace-ops.js";
import {
  isRolloutLiveMessage,
  rememberRolloutThreadMessages,
  rolloutThreadMetadata,
  readRolloutThreadMessages,
  withRolloutActiveTurn,
} from "./rollout-history.js";
import {
  agentMessageParts,
  localImageAttachmentDetails,
  materializeDataUriImage,
  saveUploadedFileAttachment,
  uploadedImagePathFromId,
  imageMimeType,
  saveUploadedImageAttachment,
  isUploadedFile,
  preview,
  largeTextPreview,
  summarizeFileChanges,
  compactStringList,
} from "./message-content.js";
import { apiError, errorMessage, validationError } from "./http-errors.js";
import { startWebPreviewTargetMonitor } from "./web-preview.js";
import {
  appendMessage,
  appendMessageDelta,
  appendMessageWithId,
  appServerThreadMessageDetail,
  dedupeThreadMessages,
  ensureKnownThread,
  localThreadMessageDetail,
  isDuplicateInitialUserMessage,
  markApprovalMessageResolved,
  maxResolvedApprovals,
  maybeReplaceDefaultTitle,
  mergeAppServerMessagesWithLocalStatus,
  mergeThreadMessagePages,
  messageWithReplacementDetail,
  preserveKnownRunningThreadState,
  rememberAppServerThread,
  rememberThreadGoal,
  replaceDuplicateInitialUserMessage,
  replaceLocalThreadId,
  replaceMessage,
  resolveRuntimeOptions,
  runtimeMetadataFromOptions,
  sortedThreads,
  threadDetailResponse,
  threadMessageDetailResponse,
  titleFromPrompt,
  trimResolvedApprovals,
  updateMessage,
  updateThread,
  upsertAppServerItemMessage,
  type ResolvedApproval,
  type RuntimeOptionSubset,
} from "./thread-store.js";
import {
  closeActiveStreamControllers,
  closeSseController,
  enqueueSseChunk,
  isClosedStreamControllerError,
  sendSse,
  sendTerminalOutputSse,
  startSseHeartbeat,
  threadIdFromStreamEvent,
  type SecureSessionHandle,
} from "./sse.js";
import {
  appServerCollaborationMode,
  appServerTurnInput,
  buildThreadOptions,
  collaborationModeTemplates,
  hasExplicitRunOptions,
  inheritExistingAppServerThreadSettings,
  promptForCollaborationMode,
  promptWithAttachmentReferences,
  promptWithAttachments,
  resolveAppServerRuntime,
  withRuntimePreferences,
} from "./run-options.js";
import {
  createAppServerTerminalPushClassifier,
  createAppServerThreadRecord,
  createThreadRecord,
  debugReason,
  latestRunningTurnId,
  observeAppServerPushNotifications,
  pendingInputRequestFromApproval,
  pendingInputRequestsForThread,
  pushNotificationEventFromApprovalRequest,
  queuedThreadInputSummary,
  removeQueuedInput,
  resolveAppServerRequest,
  runPromptBuffered,
  runPromptStreamed,
  startAppServerTurn,
  streamRunningAppServerThread,
  type PendingApproval,
  type QueuedThreadInput,
} from "./app-server-runs.js";
import {
  createApprovalCode,
  createSecureSessionHandle,
  defaultPushNotificationPreferences,
  externalRequestOrigin,
  getSecureSessionForRequest,
  getValidClientSession,
  normalizeApprovalCode,
  normalizeClientSessionId,
  pairedClientSessionIdForAuthorization,
  parseBearerToken,
  parsePlainJson,
  parseRequestJson,
  secureJson,
  validateThreadWorkspacePath,
  type PairingOptions,
} from "./request-auth.js";
import type { JsonValue, QueuedInput, RelayStateStore } from "./relay-state-store.js";
import {
  RuntimeEventProjector,
  isRuntimeEventReplayGapError,
  type RuntimeEventDraft,
} from "./runtime-event-projector.js";
import {
  attachProjectedThreadStream,
  runProjectedAppServerPrompt,
} from "./projected-app-server-runs.js";
import {
  createThreadCommandSequencer,
  type ThreadCommandSequencer,
} from "./thread-command-sequencer.js";
import { createThreadPresenceStore } from "./thread-presence.js";
import { createApprovalClaims } from "./approval-claims.js";
import {
  appServerAgentMessageParts,
  appServerThreadGoalFromParams,
  appServerTurnShell,
  appServerUserMessageDetails,
  appServerUserMessageSkills,
  appServerUserMessageText,
  defaultCodexModel,
  externalProviderModels,
  fallbackModels,
  fromUnixSeconds,
  isApprovalServerRequest,
  attachmentReferenceLabel,
  isAppServerTurnRunning,
  kindFromProtocolType,
  mapAppServerItem,
  mapAppServerMessages,
  mapAppServerModel,
  mapAppServerThread,
  mapAppServerThreadGoal,
  mapAppServerThreadState,
  meaningfulPlanText,
  normalizeRateLimitBuckets,
  objectRecord,
  planContentFromRecord,
  planDetailsFromRecord,
  promptWithAppServerImageReferences,
  proposedPlanContent,
  structuredStreamMessage,
} from "./app-server-mapping.js";
import {
  createAppServerRuntimeEventMapper,
  createAppServerRuntimeEventProjectionState,
} from "./app-server-runtime-events.js";

const requirePackage = createRequire(import.meta.url);
const relayPackage = requirePackage("../package.json") as { version: string };
type AppOptions = {
  agentProviders?: AgentProvider[];
  appServer?: CodexAppServerClient | null;
  codex?: CodexClient;
  /**
   * Shared secret required from local editor hook forwarders
   * (x-codex-relay-hook-secret header on POST /v1/hooks/:provider).
   */
  hookSecret?: string;
  pairing?: PairingOptions;
  preferences?: RuntimePreferencesStore;
  providerDoctor?: () => Promise<ProviderDoctorResponse>;
  pushNotificationSender?: PushNotificationSender;
  relayStateStore?: RelayStateStore;
  runtimeId?: string;
  syncRuntimeMode?: DesktopSyncRuntimeMode;
  tailscaleServeForPreviewUrl?: (input: {
    readonly url: string;
  }) => Promise<WorkspaceTailscaleServeResponse>;
  workspacePath?: string;
};

type ThreadMetadata = ThreadSummary;

const streamSnapshotStageMaxEvents = 512;
const streamSnapshotStageMaxBytes = 1024 * 1024;

const PairApproveRequestSchema = z.object({
  approvalCode: z.string().trim().min(1),
});

function mapAppServerBarrierSnapshotMessages(thread: AppServerThread) {
  const streamingItemIds = new Set<string>();
  for (const turn of thread.turns ?? []) {
    if (!isAppServerTurnRunning(turn)) {
      continue;
    }
    const lastItem = turn.items?.at(-1);
    for (const item of turn.items ?? []) {
      if (appServerSnapshotItemIsStreaming(item, item === lastItem)) {
        streamingItemIds.add(item.id);
      }
    }
  }

  return mapAppServerMessages(thread).map((message) =>
    streamingItemIds.has(message.id)
      ? ChatMessageSchema.parse({ ...message, state: "streaming" })
      : message,
  );
}

function appServerSnapshotItemIsStreaming(item: AppServerThreadItem, isLastItem: boolean) {
  if (item.type === "userMessage") {
    return false;
  }
  const status =
    "status" in item && typeof item.status === "string"
      ? item.status.toLowerCase().replaceAll(/[^a-z]/g, "")
      : undefined;
  if (status && ["completed", "failed", "cancelled", "canceled", "succeeded"].includes(status)) {
    return false;
  }
  if (status && ["active", "inprogress", "pending", "processing", "running"].includes(status)) {
    return true;
  }
  return (
    isLastItem &&
    [
      "agentMessage",
      "collabAgentToolCall",
      "commandExecution",
      "fileChange",
      "mcpToolCall",
      "reasoning",
      "webSearch",
    ].includes(item.type)
  );
}

export function createApp(options: AppOptions = {}) {
  const app = new Hono();
  const appServer =
    options.appServer === undefined
      ? process.env.VITEST
        ? null
        : new CodexAppServerClient()
      : options.appServer;
  const codex = options.codex ?? createCodexClient();
  const defaultAgentProviders = process.env.VITEST
    ? []
    : [new ClaudeProvider(), new CursorProvider()];
  const agentProviders = new Map<ExternalAgentProviderName, AgentProvider>(
    (options.agentProviders ?? defaultAgentProviders).map((provider) => [provider.name, provider]),
  );
  const preferences = options.preferences ?? createMemoryRuntimePreferencesStore();
  const providerDoctor = options.providerDoctor ?? (() => runProviderDoctor());
  const workspacePath = resolve(
    options.workspacePath ?? process.env.CODEX_RELAY_WORKSPACE_PATH ?? defaultWorkspacePath,
  );
  const relayRuntimeId = options.runtimeId ?? `relay-private-${randomUUID()}`;
  const relaySyncRuntimeMode = options.syncRuntimeMode ?? "relay_private";
  const appServerThreadSubscriptions =
    relaySyncRuntimeMode === "shared_live" &&
    appServer &&
    typeof appServer.resumeThread === "function"
      ? new AppServerThreadSubscriptionManager({
          appServer,
          onError(error, threadId) {
            relayDebugLog("app_server.thread_subscription_failed", {
              error: errorMessage(error),
              threadId,
            });
          },
        })
      : undefined;
  const threads = new Map<string, ThreadMetadata>();
  const messagesByThreadId = new Map<string, ChatMessage[]>();
  const liveThreads = new Map<string, ReturnType<CodexClient["startThread"]>>();
  const pendingApprovals = new Map<string, PendingApproval>();
  const resolvedApprovals = new Map<string, ResolvedApproval>();
  const approvalClaims = createApprovalClaims();
  const threadPresence = createThreadPresenceStore();
  const queuedInputsByThreadId = new Map<string, QueuedThreadInput[]>();
  const pendingRelayAppServerThreadIds = new Set<string>();
  const workspaceTerminalSessions = new Map<string, WorkspaceTerminalSession>();
  const activeAppServerTurnIdsByThreadId = new Map<string, string>();
  const appServerHistoryLoadsByThreadId = new Map<string, Promise<void>>();
  const steeringThreads = new Set<string>();
  const secureSessionsByTokenHash = new Map<string, SecureSession>();
  const mapUnavailableApprovalEvent = (event: StreamThreadRunEvent) => {
    if (event.type === "thread.input_request.created") {
      return pendingApprovals.has(event.request.id)
        ? event
        : StreamThreadRunEventSchema.parse({
            requestId: event.request.id,
            threadId: event.thread.id,
            type: "thread.input_request.resolved",
          });
    }
    if (event.type !== "thread.message.created" || event.message.kind !== "approvalRequest") {
      return event;
    }
    const approvalId = event.message.details?.approvalId;
    if (
      typeof approvalId !== "string" ||
      pendingApprovals.has(approvalId) ||
      event.message.details?.approvalResolved === true
    ) {
      return event;
    }
    return StreamThreadRunEventSchema.parse({
      ...event,
      message: {
        ...event.message,
        details: {
          ...event.message.details,
          approvalDecision: "expired",
          approvalResolved: true,
        },
      },
    });
  };
  const authenticatedClientIdForRequest = async (c: {
    req: { header: (name: string) => string | undefined };
  }) => {
    if (!options.pairing) {
      return "local-client";
    }
    const authorization = c.req.header("authorization");
    const sessionId = await pairedClientSessionIdForAuthorization(authorization, options.pairing);
    if (sessionId) {
      return sessionId;
    }
    const token = parseBearerToken(authorization);
    return token
      ? `paired-${options.pairing.hashClientToken(token).slice(0, 24)}`
      : "authenticated-client";
  };
  const activeStreamControllers = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const passiveThreadStreamsByClient = new Map<
    string,
    { close: (reason?: unknown) => void; token: object }
  >();
  const syncThread = (thread: ThreadSummary, owner: ThreadRuntimeOwner): ThreadSummary =>
    ThreadSummarySchema.parse({
      ...thread,
      degradedReason:
        relaySyncRuntimeMode === "degraded" && owner !== "relay"
          ? (thread.degradedReason ?? "Desktop sync runtime is unavailable.")
          : undefined,
      liveSyncStatus:
        owner === "relay"
          ? "live"
          : relaySyncRuntimeMode === "degraded"
            ? "degraded"
            : owner === "desktop"
              ? "read_only"
              : "live",
      runtimeId: relayRuntimeId,
      runtimeOwner: owner,
      syncRuntimeMode:
        owner === "relay" && relaySyncRuntimeMode !== "shared_live"
          ? "relay_private"
          : owner === "desktop" && relaySyncRuntimeMode !== "shared_live"
            ? "desktop_private"
            : relaySyncRuntimeMode,
    });
  const resolveSyncedThread = async (thread: ThreadSummary, inferredOwner: ThreadRuntimeOwner) => {
    const storedOwner = await options.relayStateStore?.getThreadRuntimeOwner(thread.id);
    const owner =
      storedOwner?.owner === "shared" && relaySyncRuntimeMode !== "shared_live"
        ? "desktop"
        : (storedOwner?.owner ?? inferredOwner);
    if ((!storedOwner || storedOwner.owner !== owner) && options.relayStateStore) {
      await options.relayStateStore.upsertThreadRuntimeOwner({
        owner,
        runtimeId: relayRuntimeId,
        threadId: thread.id,
      });
    }
    const synced = syncThread(thread, owner);
    threads.set(thread.id, synced);
    return synced;
  };
  const threadWriteAccess = async (threadId: string) => {
    if (!options.relayStateStore) {
      return { writable: true as const };
    }
    const storedOwner = await options.relayStateStore.getThreadRuntimeOwner(threadId);
    let owner: ThreadRuntimeOwner =
      storedOwner?.owner ??
      threads.get(threadId)?.runtimeOwner ??
      (parsePrefixedThreadId(threadId)
        ? "relay"
        : relaySyncRuntimeMode === "shared_live"
          ? "shared"
          : "desktop");
    if (owner === "shared" && relaySyncRuntimeMode !== "shared_live") {
      owner = "desktop";
      await options.relayStateStore.upsertThreadRuntimeOwner({
        owner,
        runtimeId: relayRuntimeId,
        threadId,
      });
    }
    if (owner === "desktop" && relaySyncRuntimeMode !== "shared_live") {
      return {
        writable: false as const,
        reason:
          "This Desktop task is read-only. Verify Desktop Sync Canary before writing from mobile.",
      };
    }
    return { writable: true as const };
  };
  const threadOptions = { workingDirectory: workspacePath };
  const pushNotificationDispatcher = options.pairing
    ? createPushNotificationDispatcher({
        sender: options.pushNotificationSender ?? createExpoPushNotificationSender(),
        sessions: options.pairing.sessions,
      })
    : undefined;
  const projectionState =
    appServer && options.relayStateStore
      ? createAppServerRuntimeEventProjectionState({
          activeTurnIdsByThreadId: activeAppServerTurnIdsByThreadId,
          appServer,
          messagesByThreadId,
          pendingApprovals,
          rejectUnsupportedRequests: relaySyncRuntimeMode === "relay_private",
          runtimeId: relayRuntimeId,
          threads,
        })
      : undefined;
  const appServerEventMapper = projectionState
    ? createAppServerRuntimeEventMapper(projectionState)
    : undefined;
  const classifyTerminalPush = createAppServerTerminalPushClassifier();
  const dispatchProjectedPush = (
    event: PushNotificationEvent | undefined,
    projectedCount: number,
  ) => {
    if (!event || projectedCount === 0 || !pushNotificationDispatcher) {
      return;
    }
    void pushNotificationDispatcher.dispatch(event).catch((error) => {
      relayDebugLog("push_notification.dispatch_failed", {
        error: errorMessage(error),
        intent: event.intent,
        threadId: event.threadId,
        turnId: event.turnId,
      });
    });
  };
  let schedulePersistentQueueDrain = (_threadId: string): void => undefined;
  const hasRunnablePersistentQueue = async (threadId: string) => {
    if (!options.relayStateStore) {
      return false;
    }
    const inputs = await options.relayStateStore.listQueuedInputs({
      limit: 1,
      statuses: ["queued"],
      threadId,
    });
    return inputs.some((input) => input.acceptedAs === "queued");
  };
  const preserveRunningStateForQueuedContinuation = async (
    threadId: string,
    drafts: RuntimeEventDraft[],
  ) => {
    if (!(await hasRunnablePersistentQueue(threadId))) {
      return { continued: false, drafts };
    }
    const parsedDrafts = drafts.map((draft) => ({
      draft,
      event: StreamThreadRunEventSchema.safeParse(draft.payload),
    }));
    const hasTerminalState = parsedDrafts.some(({ event }) => {
      return (
        event.success &&
        ((event.data.type === "thread.state.changed" &&
          event.data.thread.id === threadId &&
          event.data.thread.state !== "running") ||
          (event.data.type === "thread.error" &&
            event.data.thread?.id === threadId &&
            event.data.error.code === "codex_empty_response"))
      );
    });
    if (!hasTerminalState) {
      return { continued: false, drafts };
    }
    const emptyMessageIds = new Set(
      parsedDrafts.flatMap(({ event }) =>
        event.success &&
        event.data.type === "thread.message.created" &&
        event.data.message.id.startsWith("empty-turn-")
          ? [event.data.message.id]
          : [],
      ),
    );
    if (emptyMessageIds.size > 0) {
      const messages = (messagesByThreadId.get(threadId) ?? []).filter(
        (message) => !emptyMessageIds.has(message.id),
      );
      messagesByThreadId.set(threadId, messages);
      const currentThread = threads.get(threadId);
      if (currentThread) {
        threads.set(
          threadId,
          ThreadSummarySchema.parse({
            ...currentThread,
            lastActivityAt: undefined,
            lastError: undefined,
            lastMessagePreview: undefined,
            messageCount: messages.length,
          }),
        );
      }
    }
    const runningThread = updateThread(threads, messagesByThreadId, threadId, {
      lastError: undefined,
      state: "running",
    });
    const continuedDrafts = parsedDrafts.flatMap(({ draft, event }) => {
      if (!event.success) {
        return [draft];
      }
      if (
        (event.data.type === "thread.error" && event.data.error.code === "codex_empty_response") ||
        (event.data.type === "thread.message.created" && emptyMessageIds.has(event.data.message.id))
      ) {
        return [];
      }
      if (
        event.data.type !== "thread.state.changed" ||
        event.data.thread.id !== threadId ||
        event.data.thread.state === "running"
      ) {
        return [draft];
      }
      return [
        {
          ...draft,
          payload: JSON.parse(
            JSON.stringify({ ...event.data, thread: runningThread }),
          ) as JsonValue,
        },
      ];
    });
    if (!continuedDrafts.some((draft) => draft.type === "thread.state.changed")) {
      const anchor = drafts[0];
      if (anchor) {
        continuedDrafts.push({
          ...anchor,
          eventId: anchor.eventId ? `${anchor.eventId}:queued-continuation` : undefined,
          itemId: undefined,
          payload: JSON.parse(
            JSON.stringify({ thread: runningThread, type: "thread.state.changed" }),
          ) as JsonValue,
          type: "thread.state.changed",
        });
      }
    }
    return {
      continued: true,
      drafts: continuedDrafts,
    };
  };
  const runtimeEventProjector = options.relayStateStore
    ? new RuntimeEventProjector({
        appServer: appServer ?? undefined,
        invalidateProjection: appServerEventMapper
          ? (threadId) => appServerEventMapper.invalidateThread(threadId)
          : undefined,
        onError(error) {
          relayDebugLog("runtime_event.project_failed", { error: errorMessage(error) });
        },
        projectNotification: appServerEventMapper
          ? async (notification) => {
              const terminalPush = classifyTerminalPush(notification);
              let projected = appServerEventMapper.projectNotification(notification);
              let continued = false;
              if (notification.method === "turn/completed") {
                const terminalThreadId = projected.find((event) => event.threadId)?.threadId;
                if (terminalThreadId) {
                  const continuation = threadCommandSequencer
                    ? await threadCommandSequencer.runThreadOperation(terminalThreadId, () =>
                        preserveRunningStateForQueuedContinuation(terminalThreadId, projected),
                      )
                    : await preserveRunningStateForQueuedContinuation(terminalThreadId, projected);
                  projected = continuation.drafts;
                  continued = continuation.continued;
                }
              }
              if (!terminalPush.suppress) {
                dispatchProjectedPush(terminalPush.event, projected.length);
              }
              if (continued) {
                const terminalThreadId = projected.find((event) => event.threadId)?.threadId;
                if (terminalThreadId) {
                  queueMicrotask(() => schedulePersistentQueueDrain(terminalThreadId));
                }
              }
              return projected;
            }
          : undefined,
        projectRequest: appServerEventMapper
          ? async (request) => {
              const projected = await appServerEventMapper.projectRequest(request);
              dispatchProjectedPush(
                pushNotificationEventFromApprovalRequest(request),
                projected.length,
              );
              return projected;
            }
          : undefined,
        reseedProjection: appServerEventMapper
          ? (threadId) => appServerEventMapper.reseedThread(threadId)
          : undefined,
        store: options.relayStateStore,
      })
    : undefined;
  const persistedCommandInput = (input: QueuedInput): QueuedThreadInput => {
    if (!input.payload || typeof input.payload !== "object" || Array.isArray(input.payload)) {
      throw new Error(`Queued input ${input.inputId} has an invalid payload.`);
    }
    const workspace = input.payload.workspacePath;
    const parsed = inheritExistingAppServerThreadSettings(
      StreamThreadRunRequestSchema.parse(input.payload),
      true,
    );
    if (!parsed.prompt || typeof workspace !== "string" || !workspace) {
      throw new Error(`Queued input ${input.inputId} is missing prompt or workspacePath.`);
    }
    return {
      attachments: parsed.attachments ?? [],
      id: input.inputId,
      prompt: parsed.prompt,
      runOptions: parsed,
      skills: parsed.skills ?? [],
      workspacePath: workspace,
    };
  };
  const persistedQueuedInputSummary = (input: QueuedInput) => {
    const queued = persistedCommandInput(input);
    return QueuedThreadInputSchema.parse({
      ...queuedThreadInputSummary(queued),
      acceptedAs: input.acceptedAs,
      clientUserMessageId: input.clientUserMessageId,
      createdAt: input.createdAt,
      error: input.error,
      originClientId: input.originClientId,
      runtimeId: input.runtimeId,
      status: input.status,
      turnId: input.turnId,
      updatedAt: input.updatedAt,
    });
  };
  const persistentQueueStatuses = ["claimed", "failed", "processing", "queued"] as const;
  const listPersistentThreadQueue = async (threadId: string) => {
    if (!options.relayStateStore) {
      return [];
    }
    const inputs = await options.relayStateStore.listQueuedInputs({
      limit: 1_000,
      statuses: [...persistentQueueStatuses],
      threadId,
    });
    return inputs.filter((input) => input.acceptedAs === "queued");
  };
  const persistedTurnFromAcceptance = (input: QueuedInput): AppServerTurn | undefined => {
    if (!input.result || typeof input.result !== "object" || Array.isArray(input.result)) {
      return undefined;
    }
    const turn = input.result.turn;
    return turn && typeof turn === "object" && !Array.isArray(turn)
      ? (turn as unknown as AppServerTurn)
      : undefined;
  };
  const commandAdapter =
    appServer && options.relayStateStore
      ? {
          async inspectThread(_runtimeId: string, threadId: string) {
            const access = await threadWriteAccess(threadId);
            if (!access.writable) {
              return { mode: "read_only" as const, reason: access.reason };
            }
            const thread = await appServer.readThread(threadId, { includeTurns: true });
            const state = mapAppServerThreadState(thread.status);
            const turnId =
              activeAppServerTurnIdsByThreadId.get(threadId) ?? latestRunningTurnId(thread);
            return state === "running"
              ? { mode: "active" as const, turnId: turnId ?? "active-turn-unavailable" }
              : { mode: "idle" as const };
          },
          async startTurn(context: {
            clientUserMessageId: string;
            inputId: string;
            payload: JsonValue;
            threadId: string;
          }) {
            const queued = persistedCommandInput({
              acceptedAs: "start",
              clientUserMessageId: context.clientUserMessageId,
              createdAt: Date.now(),
              inputId: context.inputId,
              payload: context.payload,
              runtimeId: relayRuntimeId,
              status: "processing",
              threadId: context.threadId,
              updatedAt: Date.now(),
            });
            try {
              const turn = await startAppServerTurn(appServer, context.threadId, queued);
              return {
                kind: "started" as const,
                result: JSON.parse(JSON.stringify({ turn })) as JsonValue,
                turnId: turn.id,
              };
            } catch (error) {
              try {
                const current = await appServer.readThread(context.threadId, {
                  includeTurns: true,
                });
                if (mapAppServerThreadState(current.status) === "running") {
                  return { kind: "state_changed" as const };
                }
              } catch {}
              throw error;
            }
          },
          async steerTurn(context: {
            clientUserMessageId: string;
            expectedTurnId: string;
            inputId: string;
            payload: JsonValue;
            threadId: string;
          }) {
            const queued = persistedCommandInput({
              acceptedAs: "steering",
              clientUserMessageId: context.clientUserMessageId,
              createdAt: Date.now(),
              inputId: context.inputId,
              payload: context.payload,
              runtimeId: relayRuntimeId,
              status: "processing",
              threadId: context.threadId,
              updatedAt: Date.now(),
            });
            try {
              await appServer.steerTurn({
                clientUserMessageId: context.clientUserMessageId,
                expectedTurnId: context.expectedTurnId,
                input: appServerTurnInput(queued.prompt, queued.attachments, queued.skills),
                threadId: context.threadId,
              });
              return { kind: "steered" as const, turnId: context.expectedTurnId };
            } catch (error) {
              try {
                const current = await appServer.readThread(context.threadId, {
                  includeTurns: true,
                });
                const currentTurnId = latestRunningTurnId(current);
                if (!currentTurnId || currentTurnId !== context.expectedTurnId) {
                  return { kind: "state_changed" as const };
                }
              } catch {}
              throw error;
            }
          },
        }
      : undefined;
  const threadCommandSequencer: ThreadCommandSequencer | undefined =
    commandAdapter && options.relayStateStore
      ? createThreadCommandSequencer({ adapter: commandAdapter, store: options.relayStateStore })
      : undefined;
  const queueDrains = new Map<string, Promise<void>>();
  const publishPersistentQueueFailure = async (input: QueuedInput) => {
    if (!runtimeEventProjector) {
      return;
    }
    const result =
      input.result && typeof input.result === "object" && !Array.isArray(input.result)
        ? input.result
        : undefined;
    const reason =
      input.error ??
      (result && typeof result.reason === "string"
        ? result.reason
        : "Agent Relay could not start the queued input.");
    const code =
      input.acceptedAs === "read_only" ? "desktop_thread_read_only" : "queued_input_failed";
    const thread = updateThread(threads, messagesByThreadId, input.threadId, {
      lastError: reason,
      state: "failed",
    });
    await runtimeEventProjector.publish({
      eventId: `relay-queue-terminal:${relayRuntimeId}:${input.inputId}:${input.updatedAt}`,
      originClientId: input.originClientId,
      payload: JSON.parse(
        JSON.stringify({
          error: apiError(code, reason).error,
          thread,
          type: "thread.error",
        }),
      ) as JsonValue,
      runtimeId: relayRuntimeId,
      threadId: input.threadId,
      type: "thread.error",
    });
  };
  schedulePersistentQueueDrain = (threadId) => {
    if (
      !threadCommandSequencer ||
      !commandAdapter ||
      !options.relayStateStore ||
      !runtimeEventProjector ||
      !appServerEventMapper ||
      queueDrains.has(threadId)
    ) {
      return;
    }
    const drain = (async () => {
      await runtimeEventProjector.flush();
      for (;;) {
        const accepted = await threadCommandSequencer.startNextQueuedInput(threadId);
        if (!accepted) {
          return;
        }
        if (accepted.acceptedAs === "read_only" || accepted.status === "failed") {
          await publishPersistentQueueFailure(accepted);
          return;
        }
        const turn = persistedTurnFromAcceptance(accepted);
        if (turn) {
          const queued = persistedCommandInput(accepted);
          updateThread(threads, messagesByThreadId, threadId, {
            lastError: undefined,
            lastPrompt: promptWithAttachmentReferences(queued.prompt, queued.attachments),
            state: "running",
            ...runtimeMetadataFromOptions(queued.runOptions),
          });
          const continuation = await preserveRunningStateForQueuedContinuation(
            threadId,
            appServerEventMapper.projectTurnSnapshot(threadId, turn),
          );
          for (const draft of continuation.drafts) {
            await runtimeEventProjector.publish(draft);
          }
          if (isAppServerTurnRunning(turn)) {
            return;
          }
          continue;
        }
        // A state change requeues the command; a side-effect failure remains
        // visible for explicit retry instead of spinning in the drain loop.
        return;
      }
    })().finally(() => queueDrains.delete(threadId));
    queueDrains.set(threadId, drain);
  };
  if (threadCommandSequencer) {
    void threadCommandSequencer.listRecoverableQueuedInputs().then(async (inputs) => {
      for (const input of inputs) {
        if (input.status !== "queued") {
          await threadCommandSequencer.recoverQueuedInput(input.inputId);
        }
      }
      for (const threadId of new Set(inputs.map((input) => input.threadId))) {
        schedulePersistentQueueDrain(threadId);
      }
    });
  }
  if (appServer && pushNotificationDispatcher && !runtimeEventProjector) {
    observeAppServerPushNotifications(appServer, pushNotificationDispatcher);
  }
  const scheduleAppServerHistoryLoad = (threadId: string, cachedMessages: ChatMessage[]) => {
    if (!appServer || appServerHistoryLoadsByThreadId.has(threadId)) {
      return;
    }
    const startedAt = Date.now();
    relayDebugLog("thread.detail.history.background_started", {
      cachedMessageCount: cachedMessages.length,
      threadId,
    });
    const load = appServer
      .readThread(threadId, { includeTurns: true })
      .then((threadWithTurns) => {
        const mappedThread = rememberAppServerThread(threads, threadWithTurns);
        const messages = mergeAppServerMessagesWithLocalStatus(
          mapAppServerMessages(threadWithTurns),
          messagesByThreadId.get(threadId) ?? cachedMessages,
        );
        messagesByThreadId.set(threadId, messages);
        relayDebugLog("thread.detail.history.background_completed", {
          durationMs: Date.now() - startedAt,
          messageCount: messages.length,
          state: mappedThread.state,
          threadId,
        });
      })
      .catch((error) => {
        relayDebugLog("thread.detail.history.background_failed", {
          durationMs: Date.now() - startedAt,
          error: errorMessage(error),
          threadId,
        });
      })
      .finally(() => {
        appServerHistoryLoadsByThreadId.delete(threadId);
      });
    appServerHistoryLoadsByThreadId.set(threadId, load);
  };

  // ── External agent providers (claude / cursor) ────────────────────────────
  // Provider threads live behind prefixed ids ("claude:<uuid>") and reuse the
  // exact SSE + chat-message contract the mobile app already renders for
  // Codex, so the app needs no per-provider protocol knowledge.

  const providerHistoryMessages = (
    threadId: string,
    history: ProviderThreadHistory,
  ): ChatMessage[] => {
    const fallbackTimestamp = new Date().toISOString();
    return history.messages.map((entry, index) =>
      ChatMessageSchema.parse({
        id: `${threadId}-history-${index}`,
        threadId,
        role: entry.role,
        kind: entry.kind ?? "chat",
        content: entry.content,
        details: entry.details,
        createdAt: entry.createdAt ?? fallbackTimestamp,
        state: entry.state ?? "completed",
      }),
    );
  };

  const listExternalProviderThreads = async (): Promise<ThreadMetadata[]> => {
    const discovered = (
      await Promise.all(
        [...agentProviders.values()].map(async (provider) => {
          try {
            return await provider.listThreads();
          } catch (error) {
            relayDebugLog("agent_provider.list_failed", {
              provider: provider.name,
              error: errorMessage(error),
            });
            return [];
          }
        }),
      )
    ).flat();
    const byId = new Map(discovered.map((thread) => [thread.id, thread]));
    // Live in-memory records win over disk scans (fresher state, pending ids),
    // except editor-hook "running" from discovery upgrades a non-running
    // record so the drawer still shows IDE activity for cached threads.
    for (const [id, record] of threads) {
      if (!parsePrefixedThreadId(id)) {
        continue;
      }
      const discoveredThread = byId.get(id);
      const merged =
        discoveredThread?.state === "running" && record.state !== "running"
          ? { ...record, state: discoveredThread.state, updatedAt: discoveredThread.updatedAt }
          : record;
      byId.set(id, merged);
    }
    return [...byId.values()].sort(
      (a, b) => Date.parse(b.updatedAt ?? "") - Date.parse(a.updatedAt ?? ""),
    );
  };

  const readExternalProviderThread = async (
    threadId: string,
  ): Promise<{ thread: ThreadMetadata; messages: ChatMessage[] } | undefined> => {
    const parsedId = parsePrefixedThreadId(threadId);
    if (!parsedId) {
      return undefined;
    }
    const provider = agentProviders.get(parsedId.provider);
    if (!provider) {
      return undefined;
    }
    const known = threads.get(threadId);
    const cachedMessages = messagesByThreadId.get(threadId) ?? [];
    let history: ProviderThreadHistory | undefined;
    try {
      history = await provider.readThreadHistory(parsedId.nativeId);
    } catch (error) {
      relayDebugLog("agent_provider.read_failed", {
        provider: provider.name,
        threadId,
        error: errorMessage(error),
      });
    }
    if (!history && !known) {
      return undefined;
    }
    const historyMessages = history ? providerHistoryMessages(threadId, history) : [];
    // While a live turn is streaming, the in-memory transcript is the source
    // of truth; persisted history wins once it has caught up.
    const messages =
      known?.state === "running" || cachedMessages.length > historyMessages.length
        ? cachedMessages
        : historyMessages;
    const firstUserMessage = messages.find((message) => message.role === "user");
    const cleanedTitleSource = firstUserMessage
      ? cleanUserTitleText(firstUserMessage.content)
      : undefined;
    const thread =
      known ??
      ThreadSummarySchema.parse({
        id: threadId,
        provider: parsedId.provider,
        title: titleFromPrompt(cleanedTitleSource) ?? `${parsedId.provider} thread`,
        createdAt: messages[0]?.createdAt ?? new Date().toISOString(),
        updatedAt: messages.at(-1)?.createdAt ?? new Date().toISOString(),
        state: "idle",
        messageCount: messages.length,
      });
    threads.set(threadId, { ...thread, messageCount: messages.length });
    messagesByThreadId.set(threadId, messages);
    const persisted = threads.get(threadId)!;
    // Overlay editor-hook liveness onto the response only; the persisted
    // record keeps its own lifecycle so app-run bookkeeping stays untouched.
    const responseThread =
      persisted.state !== "running" && provider.isThreadActive?.(parsedId.nativeId)
        ? { ...persisted, state: "running" as const, activeTurnOrigin: "external" as const }
        : persisted;
    return { thread: responseThread, messages };
  };

  const replaceExternalProviderThreadId = (previousId: string, nextId: string): string => {
    if (previousId === nextId || threads.has(nextId)) {
      return threads.has(nextId) ? nextId : previousId;
    }
    const record = threads.get(previousId);
    if (!record) {
      return previousId;
    }
    threads.delete(previousId);
    threads.set(nextId, { ...record, id: nextId });
    const messages = (messagesByThreadId.get(previousId) ?? []).map((message) => ({
      ...message,
      threadId: nextId,
    }));
    messagesByThreadId.delete(previousId);
    messagesByThreadId.set(nextId, messages);
    return nextId;
  };

  const externalProviderPrompt = (prompt: string, skills: PromptSkill[]): string => {
    const cleanPrompt = stripPromptSkillMentions(prompt, skills);
    if (skills.length === 0) {
      return cleanPrompt;
    }
    const skillInstructions = skills.map(
      (skill) => `- $${skill.name}: read and follow ${skill.path}`,
    );
    return [
      cleanPrompt,
      "",
      "<agent_relay_skills>",
      "Before acting, read the selected SKILL.md files and follow their instructions:",
      ...skillInstructions,
      "</agent_relay_skills>",
    ].join("\n");
  };

  const runExternalProviderPromptStreamed = async (input: {
    controller: ReadableStreamDefaultController<Uint8Array>;
    encoder: TextEncoder;
    prompt: string;
    provider: AgentProvider;
    nativeThreadId: string;
    secureSession?: SecureSessionHandle;
    skills: PromptSkill[];
    threadId: string;
    model?: string;
    workspacePath: string;
  }): Promise<void> => {
    let activeThreadId = input.threadId;
    let assistantMessage: ChatMessage | undefined;
    let reasoningMessage: ChatMessage | undefined;
    const displayPrompt = stripPromptSkillMentions(input.prompt, input.skills);
    try {
      const userMessage = appendMessage(messagesByThreadId, activeThreadId, {
        role: "user",
        content: displayPrompt,
      });
      let threadSummary = updateThread(threads, messagesByThreadId, activeThreadId, {
        state: "running",
        activeTurnOrigin: "relay",
        lastPrompt: displayPrompt,
        lastError: undefined,
        model: input.model,
        title: maybeReplaceDefaultTitle(threads.get(activeThreadId)?.title, displayPrompt),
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
      assistantMessage = appendMessage(messagesByThreadId, activeThreadId, {
        role: "assistant",
        content: "",
        state: "streaming",
      });
      sendSse(input.controller, input.encoder, input.secureSession, {
        type: "thread.message.created",
        thread: threadSummary,
        message: assistantMessage,
      });

      let failure: string | undefined;
      let finalResult = "";
      await input.provider.runTurn({
        nativeThreadId: input.nativeThreadId,
        prompt: externalProviderPrompt(input.prompt, input.skills),
        workspacePath: input.workspacePath,
        model: input.model,
        emit: (event) => {
          switch (event.type) {
            case "native.id": {
              activeThreadId = replaceExternalProviderThreadId(
                activeThreadId,
                prefixedThreadId(input.provider.name, event.nativeThreadId),
              );
              return;
            }
            case "assistant.delta": {
              if (!assistantMessage) {
                return;
              }
              const patch = appendMessageDelta(
                messagesByThreadId,
                activeThreadId,
                assistantMessage.id,
                event.text,
              );
              assistantMessage = patch.message;
              if (patch.delta) {
                sendSse(input.controller, input.encoder, input.secureSession, {
                  type: "thread.message.delta",
                  threadId: activeThreadId,
                  messageId: assistantMessage.id,
                  delta: patch.delta,
                });
              }
              return;
            }
            case "reasoning.delta": {
              if (!reasoningMessage) {
                reasoningMessage = appendMessage(messagesByThreadId, activeThreadId, {
                  role: "reasoning",
                  kind: "thinking",
                  content: "",
                  state: "streaming",
                });
                sendSse(input.controller, input.encoder, input.secureSession, {
                  type: "thread.message.created",
                  thread: threadSummary,
                  message: reasoningMessage,
                });
              }
              const patch = appendMessageDelta(
                messagesByThreadId,
                activeThreadId,
                reasoningMessage.id,
                event.text,
              );
              reasoningMessage = patch.message;
              if (patch.delta) {
                sendSse(input.controller, input.encoder, input.secureSession, {
                  type: "thread.message.delta",
                  threadId: activeThreadId,
                  messageId: reasoningMessage.id,
                  delta: patch.delta,
                });
              }
              return;
            }
            case "status.message": {
              const statusMessage = appendMessage(messagesByThreadId, activeThreadId, {
                role: event.role,
                kind: (event.kind ?? "toolActivity") as ChatMessage["kind"],
                content: event.content,
                details: event.details,
                state: "completed",
              });
              threadSummary = updateThread(threads, messagesByThreadId, activeThreadId, {
                state: "running",
              });
              sendSse(input.controller, input.encoder, input.secureSession, {
                type: "thread.message.created",
                thread: threadSummary,
                message: statusMessage,
              });
              return;
            }
            case "input.request": {
              const questions = event.questions.map((question) => ({
                header: question.header,
                id: question.id,
                options: question.options,
                question: question.question,
              }));
              pendingApprovals.set(event.requestId, {
                kind: "structuredUserInput",
                method: `agentProvider/${input.provider.name}/input`,
                questions,
                requestId: -1,
                resolveExternal: event.resolve,
                threadId: activeThreadId,
              });
              threadSummary = updateThread(threads, messagesByThreadId, activeThreadId, {
                state: "running",
              });
              sendSse(input.controller, input.encoder, input.secureSession, {
                type: "thread.input_request.created",
                request: pendingInputRequestFromApproval(
                  { approvalId: event.requestId, questions },
                  activeThreadId,
                ),
                thread: threadSummary,
              });
              return;
            }
            case "approval.request": {
              const approvalMessage = appendMessage(messagesByThreadId, activeThreadId, {
                role: "status",
                kind: "approvalRequest",
                content: event.content,
                details: event.details,
                state: "completed",
              });
              pendingApprovals.set(event.approvalId, {
                kind: "commandExecution",
                messageId: approvalMessage.id,
                method: `agentProvider/${input.provider.name}`,
                requestId: -1,
                resolveExternal: event.resolve,
                threadId: activeThreadId,
              });
              threadSummary = updateThread(threads, messagesByThreadId, activeThreadId, {
                state: "running",
              });
              sendSse(input.controller, input.encoder, input.secureSession, {
                type: "thread.message.created",
                thread: threadSummary,
                message: approvalMessage,
              });
              return;
            }
            case "turn.completed": {
              finalResult = event.result;
              return;
            }
            case "turn.failed": {
              failure = event.error;
              return;
            }
          }
        },
      });

      if (failure) {
        throw new Error(failure);
      }

      if (assistantMessage) {
        assistantMessage = updateMessage(messagesByThreadId, activeThreadId, assistantMessage.id, {
          ...(assistantMessage.content ? {} : { content: finalResult }),
          state: "completed",
        });
      }
      if (reasoningMessage) {
        reasoningMessage = updateMessage(messagesByThreadId, activeThreadId, reasoningMessage.id, {
          state: "completed",
        });
      }
      threadSummary = updateThread(threads, messagesByThreadId, activeThreadId, {
        state: "completed",
        lastResult: assistantMessage?.content || finalResult,
        lastError: undefined,
      });
      if (assistantMessage) {
        sendSse(input.controller, input.encoder, input.secureSession, {
          type: "thread.message.completed",
          thread: threadSummary,
          message: assistantMessage,
        });
      }
      if (reasoningMessage) {
        sendSse(input.controller, input.encoder, input.secureSession, {
          type: "thread.message.completed",
          thread: threadSummary,
          message: reasoningMessage,
        });
      }
      sendSse(input.controller, input.encoder, input.secureSession, {
        type: "thread.state.changed",
        thread: threadSummary,
      });
    } catch (error) {
      const threadSummary = updateThread(threads, messagesByThreadId, activeThreadId, {
        state: "failed",
        lastError: errorMessage(error),
      });
      const errorBody = apiError(
        `${input.provider.name}_run_failed`,
        threadSummary.lastError ?? `${input.provider.name} run failed.`,
      );
      appendMessage(messagesByThreadId, activeThreadId, {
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
  };

  app.use("*", cors());
  app.use("*", async (c, next) => {
    if (
      !options.pairing ||
      c.req.method === "OPTIONS" ||
      c.req.path === apiPaths.version ||
      c.req.path.startsWith(`${apiPaths.imageAttachments}/`) ||
      c.req.path === apiPaths.sessionsClear ||
      c.req.path.startsWith(apiPaths.pair) ||
      // Editor hook forwarders are local processes without pairing tokens;
      // the endpoint enforces its own shared-secret header.
      c.req.path.startsWith("/v1/hooks/")
    ) {
      await next();
      return;
    }

    const token = parseBearerToken(c.req.header("authorization"));
    const tokenHash = token ? options.pairing.hashClientToken(token) : undefined;
    const validSession = tokenHash
      ? await options.pairing.sessions.getValidSession(tokenHash, Date.now())
      : undefined;
    if (!tokenHash || !validSession) {
      return c.json(apiError("unauthorized", "Pair this device with the Agent Relay server."), 401);
    }
    if (options.pairing.serverIdentity && !secureSessionsByTokenHash.has(tokenHash)) {
      if (validSession.secureSession) {
        secureSessionsByTokenHash.set(tokenHash, validSession.secureSession);
      } else {
        return c.json(
          apiError("secure_session_required", "Secure session expired. Pair this device again."),
          401,
        );
      }
    }

    await next();
  });

  app.use("/v1/threads/*", async (c, next) => {
    if (c.req.method === "GET" || c.req.method === "HEAD" || c.req.method === "OPTIONS") {
      await next();
      return;
    }
    const match = /^\/v1\/threads\/([^/]+)(?:\/|$)/.exec(c.req.path);
    const threadId = match?.[1] ? decodeURIComponent(match[1]) : undefined;
    if (
      !threadId ||
      c.req.path.endsWith("/runs/stream") ||
      c.req.path.endsWith("/input") ||
      c.req.path.endsWith("/presence")
    ) {
      await next();
      return;
    }
    const access = await threadWriteAccess(threadId);
    if (!access.writable) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("desktop_thread_read_only", access.reason),
        409,
      );
    }
    await next();
  });

  app.get(apiPaths.version, async (c) => {
    const response: VersionResponse = VersionResponseSchema.parse({
      ok: true,
      service: "codex-relay-server",
      packageName: "codex-relay",
      packageVersion: relayPackage.version,
      capabilities: {
        desktopSyncCanary: true,
        eventReplay: true,
        persistentQueue: true,
        streamSnapshotV1: Boolean(runtimeEventProjector && appServerEventMapper && appServer),
      },
    });

    return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
  });

  // Editor hook ingest: local hooks.json forwarders POST raw hook payloads so
  // providers can track live IDE activity (running state, transcript paths)
  // and refresh mirrors immediately. Guarded by a local shared secret instead
  // of pairing tokens because the forwarder is not a paired mobile client.
  app.post("/v1/hooks/:provider", async (c) => {
    if (!options.hookSecret) {
      return c.json(apiError("hooks_disabled", "Hook ingest is not enabled on this server."), 404);
    }
    if (c.req.header("x-codex-relay-hook-secret") !== options.hookSecret) {
      return c.json(apiError("unauthorized", "Invalid hook secret."), 401);
    }
    const providerName = c.req.param("provider");
    const provider = agentProviders.get(providerName as ExternalAgentProviderName);
    if (!provider?.notifyHookEvent) {
      return c.json(apiError("unsupported", `No hook ingest for provider ${providerName}.`), 404);
    }
    let payload: Record<string, unknown>;
    try {
      payload = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json(apiError("invalid_request", "Hook payload must be JSON."), 400);
    }
    // Cursor hooks send conversation_id; Claude Code hooks send session_id.
    const nativeThreadId =
      typeof payload.conversation_id === "string"
        ? payload.conversation_id
        : typeof payload.session_id === "string"
          ? payload.session_id
          : undefined;
    const hookEventName =
      typeof payload.hook_event_name === "string" ? payload.hook_event_name : undefined;
    if (!nativeThreadId || !hookEventName) {
      return c.json(
        apiError(
          "invalid_request",
          "Hook payload needs conversation_id/session_id and hook_event_name.",
        ),
        400,
      );
    }
    provider.notifyHookEvent({
      hookEventName,
      nativeThreadId,
      transcriptPath:
        typeof payload.transcript_path === "string" ? payload.transcript_path : undefined,
      workspaceRoots: Array.isArray(payload.workspace_roots)
        ? payload.workspace_roots.filter((root): root is string => typeof root === "string")
        : undefined,
      text: typeof payload.text === "string" ? payload.text.slice(0, 65_536) : undefined,
    });
    return c.json({ ok: true });
  });

  app.post(apiPaths.pair, async (c) => {
    if (!options.pairing) {
      return c.json(apiError("pairing_disabled", "Pairing is not enabled on this server."), 404);
    }

    options.pairing.onPairAttempt?.({
      remoteAddress:
        c.req.header("x-forwarded-for") ??
        c.req.header("x-real-ip") ??
        c.req.header("cf-connecting-ip"),
    });
    const parsed = await parsePlainJson(c.req.raw, PairRequestSchema);
    if (!parsed.success) {
      return c.json(validationError(parsed.error), 400);
    }

    if (!parsed.data.secure || !options.pairing.serverIdentity) {
      return c.json(
        apiError("secure_pairing_required", "Pairing requires the secure QR approval flow."),
        400,
      );
    }

    await options.pairing.sessions.pruneExpired(Date.now());
    const approvalCode = await createApprovalCode(options.pairing.sessions);
    const expiresAt = Date.now() + (options.pairing.approvalTtlMs ?? 5 * 60 * 1000);
    const requestOrigin = externalRequestOrigin(c.req.url, (name) => c.req.header(name));
    const shouldAutoApprove = Boolean(options.pairing.dangerouslyAutoApprove);
    await options.pairing.sessions.createPendingPairing({
      approved: shouldAutoApprove,
      approvalCode,
      clientEphemeralPublicKey: parsed.data.secure.clientEphemeralPublicKey,
      clientSessionId: parsed.data.clientSessionId,
      clientName: parsed.data.clientName,
      clientNonce: parsed.data.secure.clientNonce,
      expiresAt,
      serverUrl: requestOrigin,
    });
    if (shouldAutoApprove) {
      options.pairing.onPairApproved?.({ approvalCode, clientName: parsed.data.clientName });
    } else {
      options.pairing.onPairApprovalRequested?.({
        approvalCode,
        clientName: parsed.data.clientName,
      });
    }
    const response = PairResponseSchema.parse({
      approvalCode,
      approvalExpiresAt: new Date(expiresAt).toISOString(),
    });
    return c.json(response, 202);
  });

  app.get("/v1/pair/:approvalCode", async (c) => {
    if (!options.pairing?.serverIdentity) {
      return c.json(apiError("pairing_disabled", "Pairing is not enabled on this server."), 404);
    }

    const approvalCode = normalizeApprovalCode(c.req.param("approvalCode"));
    const pending = await options.pairing.sessions.getPendingPairing(approvalCode, Date.now());
    if (!pending) {
      return c.json(apiError("pairing_expired", "The pairing approval code has expired."), 410);
    }
    if (!pending.approved) {
      return c.json(
        PairResponseSchema.parse({
          approvalCode,
          approvalExpiresAt: new Date(pending.expiresAt).toISOString(),
        }),
        202,
      );
    }

    await options.pairing.sessions.pruneExpired(Date.now());
    const clientToken = options.pairing.createClientToken();
    const expiresAt = Date.now() + options.pairing.tokenTtlMs;
    const tokenHash = options.pairing.hashClientToken(clientToken);
    const clientTokenExpiresAt = new Date(expiresAt).toISOString();
    const pairing = createSecurePairing({
      approvalCode,
      clientEphemeralPublicKey: pending.clientEphemeralPublicKey,
      clientNonce: pending.clientNonce,
      clientToken,
      clientTokenExpiresAt,
      keyEpoch: 1,
      serverIdentity: options.pairing.serverIdentity,
      serverUrl: pending.serverUrl,
    });
    const tokenCount = await options.pairing.sessions.createSession(tokenHash, {
      clientSessionId: pending.clientSessionId,
      clientName: pending.clientName,
      expiresAt,
      secureSession: pairing.session,
    });
    await options.pairing.sessions.deletePendingPairing(approvalCode);
    options.pairing.onPaired?.({ clientName: pending.clientName, tokenCount });
    secureSessionsByTokenHash.set(tokenHash, pairing.session);
    return c.json(PairResponseSchema.parse({ secure: pairing.response }), 201);
  });

  app.post(apiPaths.pairApprove, async (c) => {
    if (!options.pairing) {
      return c.json(apiError("pairing_disabled", "Pairing is not enabled on this server."), 404);
    }
    if (
      options.pairing.approvalSecret &&
      c.req.header("x-codex-relay-approve-secret") !== options.pairing.approvalSecret
    ) {
      return c.json(apiError("unauthorized", "Pairing approval must come from this machine."), 401);
    }

    const parsed = await parsePlainJson(c.req.raw, PairApproveRequestSchema);
    if (!parsed.success) {
      return c.json(validationError(parsed.error), 400);
    }

    const approvalCode = normalizeApprovalCode(parsed.data.approvalCode);
    const pending = await options.pairing.sessions.approvePendingPairing(approvalCode, Date.now());
    if (!pending) {
      return c.json(apiError("not_found", "No pending pairing request matches that code."), 404);
    }

    options.pairing.onPairApproved?.({ approvalCode, clientName: pending.clientName });
    return c.json({ ok: true });
  });

  app.post(apiPaths.sessionsClear, async (c) => {
    if (!options.pairing) {
      return c.json(apiError("pairing_disabled", "Pairing is not enabled on this server."), 404);
    }
    if (
      options.pairing.approvalSecret &&
      c.req.header("x-codex-relay-approve-secret") !== options.pairing.approvalSecret
    ) {
      return c.json(apiError("unauthorized", "Pairing clear must come from this machine."), 401);
    }

    const result = await options.pairing.sessions.clearAll();
    secureSessionsByTokenHash.clear();
    for (const stream of passiveThreadStreamsByClient.values()) {
      stream.close("pairings-cleared");
    }
    passiveThreadStreamsByClient.clear();
    closeActiveStreamControllers(activeStreamControllers);
    options.pairing.onPairingsCleared?.(result);
    return c.json({ ok: true, ...result });
  });

  app.post(apiPaths.sessionRefresh, async (c) => {
    if (!options.pairing) {
      return c.json(apiError("pairing_disabled", "Pairing is not enabled on this server."), 404);
    }

    const oldToken = parseBearerToken(c.req.header("authorization"));
    const oldSession = oldToken
      ? await getValidClientSession(options.pairing, oldToken)
      : undefined;
    if (!oldToken || !oldSession) {
      return c.json(apiError("unauthorized", "Pair this device with the Agent Relay server."), 401);
    }

    const clientToken = options.pairing.createClientToken();
    const expiresAt = Date.now() + options.pairing.tokenTtlMs;
    const oldTokenHash = options.pairing.hashClientToken(oldToken);
    const newTokenHash = options.pairing.hashClientToken(clientToken);
    const clientSessionId =
      normalizeClientSessionId(c.req.header("x-codex-relay-client-session-id")) ??
      oldSession.clientSessionId;
    const tokenCount = await options.pairing.sessions.rotateSession(oldTokenHash, newTokenHash, {
      clientSessionId,
      clientName: oldSession.clientName,
      expiresAt,
      secureSession: secureSessionsByTokenHash.get(oldTokenHash) ?? oldSession.secureSession,
    });
    const secureSession = secureSessionsByTokenHash.get(oldTokenHash) ?? oldSession.secureSession;
    if (secureSession) {
      secureSessionsByTokenHash.set(oldTokenHash, secureSession);
    }
    options.pairing.onTokenRefreshed?.({
      clientName: oldSession.clientName,
      tokenCount,
    });

    const response: PairResponse = PairResponseSchema.parse({
      clientToken,
      clientTokenExpiresAt: new Date(expiresAt).toISOString(),
    });
    const jsonResponse = await secureJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      response,
      201,
    );
    if (secureSession) {
      secureSessionsByTokenHash.delete(oldTokenHash);
      secureSessionsByTokenHash.set(newTokenHash, secureSession);
      await options.pairing.sessions.updateSecureSession(newTokenHash, secureSession);
    }
    return jsonResponse;
  });

  app.get(apiPaths.status, async (c) => {
    const response: StatusResponse = StatusResponseSchema.parse({
      ok: true,
      service: "codex-relay-server",
      sdkAvailable: Boolean(codex),
      machineName: hostname(),
      workspacePath,
      threadCount: threads.size,
      appServerAvailable: Boolean(appServer),
      preferences: await preferences.read(workspacePath),
      runtimePreferencesByWorkspacePath: await preferences.readByWorkspacePath(),
    });

    return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
  });

  app.get(apiPaths.doctor, async (c) => {
    const response = ProviderDoctorResponseSchema.parse(await providerDoctor());
    return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
  });

  app.patch(apiPaths.preferences, async (c) => {
    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      UpdateRuntimePreferencesRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }

    const targetThread = parsed.data.threadId
      ? await ensureKnownThread({
          appServer,
          threadId: parsed.data.threadId,
          messagesByThreadId,
          threads,
        })
      : undefined;
    if (parsed.data.threadId && !targetThread) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("not_found", `Thread ${parsed.data.threadId} is not known to this server.`),
        404,
      );
    }

    if (parsed.data.threadId || parsed.data.workspacePath) {
      const targetWorkspacePath = parsed.data.workspacePath ?? targetThread?.cwd ?? workspacePath;
      const response = RuntimePreferencesResponseSchema.parse({
        preferences: await preferences.update(parsed.data, targetWorkspacePath),
        runtimePreferencesByWorkspacePath: await preferences.readByWorkspacePath(),
        workspacePath: targetWorkspacePath,
      });
      return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
    }

    const response = RuntimePreferencesResponseSchema.parse({
      preferences: await preferences.update(parsed.data, workspacePath),
      runtimePreferencesByWorkspacePath: await preferences.readByWorkspacePath(),
      workspacePath,
    });
    return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
  });

  app.get(apiPaths.pushNotifications, async (c) => {
    const clientSessionId = await pairedClientSessionIdForAuthorization(
      c.req.header("authorization"),
      options.pairing,
    );
    if (!clientSessionId) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(
          "push_notifications_unavailable",
          "Pair this device again to manage notifications.",
        ),
        401,
      );
    }

    const subscription =
      await options.pairing!.sessions.getPushNotificationSubscription(clientSessionId);
    const response = PushNotificationSettingsResponseSchema.parse({
      preferences: subscription
        ? {
            actionRequired: subscription.actionRequired,
            turnTerminal: subscription.turnTerminal,
          }
        : defaultPushNotificationPreferences(),
      registered: Boolean(subscription),
    });
    return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
  });

  app.put(apiPaths.pushNotifications, async (c) => {
    if (!options.pairing) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("pairing_required", "Pair this device before registering notifications."),
        404,
      );
    }
    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      RegisterPushNotificationRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }

    const clientSessionId = await pairedClientSessionIdForAuthorization(
      c.req.header("authorization"),
      options.pairing,
    );
    if (!clientSessionId) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(
          "push_notifications_unavailable",
          "Pair this device again to manage notifications.",
        ),
        401,
      );
    }

    await options.pairing.sessions.upsertPushNotificationSubscription({
      actionRequired: parsed.data.preferences.actionRequired,
      clientSessionId,
      expoPushToken: parsed.data.expoPushToken,
      platform: parsed.data.platform,
      turnTerminal: parsed.data.preferences.turnTerminal,
    });
    const response = PushNotificationSettingsResponseSchema.parse({
      preferences: parsed.data.preferences,
      registered: true,
    });
    return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
  });

  app.delete(apiPaths.pushNotifications, async (c) => {
    const clientSessionId = await pairedClientSessionIdForAuthorization(
      c.req.header("authorization"),
      options.pairing,
    );
    if (!clientSessionId) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(
          "push_notifications_unavailable",
          "Pair this device again to manage notifications.",
        ),
        401,
      );
    }

    await options.pairing!.sessions.deletePushNotificationSubscription(clientSessionId);
    const response = PushNotificationSettingsResponseSchema.parse({
      preferences: defaultPushNotificationPreferences(),
      registered: false,
    });
    return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
  });

  app.get(apiPaths.workspaceDirectories, async (c) => {
    const requestedPath = c.req.query("path");
    const targetPath = resolve(requestedPath ?? workspacePath);

    try {
      const targetStat = await stat(targetPath);
      if (!targetStat.isDirectory()) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("invalid_workspace_path", "Workspace path must be a directory."),
          400,
        );
      }

      const entries = await readdir(targetPath, { withFileTypes: true });
      const directories = entries
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => ({
          name: entry.name,
          path: resolve(targetPath, entry.name),
        }))
        .sort((left, right) => left.name.localeCompare(right.name));

      const response: ListWorkspaceDirectoriesResponse =
        ListWorkspaceDirectoriesResponseSchema.parse({
          rootPath: workspacePath,
          path: targetPath,
          parentPath: dirname(targetPath) === targetPath ? null : dirname(targetPath),
          directories,
        });
      return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("workspace_unavailable", errorMessage(error)),
        400,
      );
    }
  });

  app.get(apiPaths.workspaceWorktrees, async (c) => {
    try {
      const selectedWorkspacePath = await validateThreadWorkspacePath(
        workspacePath,
        c.req.query("workspacePath"),
      );
      if (!selectedWorkspacePath.success) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("invalid_workspace_path", selectedWorkspacePath.error),
          400,
        );
      }
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        ListWorkspaceWorktreesResponseSchema.parse({
          workspacePath: selectedWorkspacePath.path,
          worktrees: await listGitWorktrees(selectedWorkspacePath.path),
        }),
      );
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("worktrees_unavailable", errorMessage(error)),
        502,
      );
    }
  });

  app.post(apiPaths.workspaceWorktrees, async (c) => {
    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      CreateWorkspaceWorktreeRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }
    try {
      const selectedWorkspacePath = await validateThreadWorkspacePath(
        workspacePath,
        parsed.data.workspacePath,
      );
      if (!selectedWorkspacePath.success) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("invalid_workspace_path", selectedWorkspacePath.error),
          400,
        );
      }
      const worktree = await createGitWorktree({
        branch: parsed.data.branch,
        newBranch: parsed.data.newBranch,
        path: parsed.data.path,
        startPoint: parsed.data.startPoint,
        workspacePath: selectedWorkspacePath.path,
      });
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        CreateWorkspaceWorktreeResponseSchema.parse({
          message: `Created worktree at ${worktree.path}.`,
          worktree,
        }),
      );
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("worktree_create_failed", errorMessage(error)),
        502,
      );
    }
  });

  app.post(apiPaths.workspaceWorktreeRemove, async (c) => {
    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      RemoveWorkspaceWorktreeRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }
    try {
      const selectedWorkspacePath = await validateThreadWorkspacePath(
        workspacePath,
        parsed.data.workspacePath,
      );
      if (!selectedWorkspacePath.success) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("invalid_workspace_path", selectedWorkspacePath.error),
          400,
        );
      }
      const result = await removeGitWorktree({
        path: parsed.data.path,
        workspacePath: selectedWorkspacePath.path,
      });
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        WorkspaceWorktreeMutationResponseSchema.parse({
          message: `Removed worktree at ${result.removedPath}.`,
          removedPath: result.removedPath,
          workspacePath: selectedWorkspacePath.path,
          worktrees: result.worktrees,
        }),
      );
    } catch (error) {
      const blocked = error instanceof GitWorktreeRemovalBlockedError;
      const status = blocked ? (error.reason === "not_found" ? 404 : 409) : 502;
      const code = blocked ? `worktree_remove_${error.reason}` : "worktree_remove_failed";
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(code, errorMessage(error)),
        status,
      );
    }
  });

  app.post(apiPaths.workspaceWorktreesPrune, async (c) => {
    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      PruneWorkspaceWorktreesRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }
    try {
      const selectedWorkspacePath = await validateThreadWorkspacePath(
        workspacePath,
        parsed.data.workspacePath,
      );
      if (!selectedWorkspacePath.success) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("invalid_workspace_path", selectedWorkspacePath.error),
          400,
        );
      }
      const worktrees = await pruneGitWorktrees(selectedWorkspacePath.path);
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        WorkspaceWorktreeMutationResponseSchema.parse({
          message: "Pruned stale Git worktree metadata.",
          workspacePath: selectedWorkspacePath.path,
          worktrees,
        }),
      );
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("worktree_prune_failed", errorMessage(error)),
        502,
      );
    }
  });

  app.get(apiPaths.workspaceChanges, async (c) => {
    try {
      const selectedWorkspacePath = await validateThreadWorkspacePath(
        workspacePath,
        c.req.query("workspacePath"),
      );
      if (!selectedWorkspacePath.success) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("invalid_workspace_path", selectedWorkspacePath.error),
          400,
        );
      }

      const changes = await readWorkspaceChanges(selectedWorkspacePath.path);
      const response = WorkspaceChangesResponseSchema.parse({
        workspacePath: selectedWorkspacePath.path,
        ...changes,
      });
      return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("workspace_changes_unavailable", errorMessage(error)),
        400,
      );
    }
  });

  app.post(apiPaths.workspaceCheckout, async (c) => {
    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      CheckoutWorkspaceBranchRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }

    try {
      const selectedWorkspacePath = await validateThreadWorkspacePath(
        workspacePath,
        parsed.data.workspacePath,
      );
      if (!selectedWorkspacePath.success) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("invalid_workspace_path", selectedWorkspacePath.error),
          400,
        );
      }

      const branchExists = await localGitBranchExists(
        selectedWorkspacePath.path,
        parsed.data.branch,
      );
      const output = branchExists
        ? await git(selectedWorkspacePath.path, ["checkout", parsed.data.branch])
        : await git(selectedWorkspacePath.path, ["checkout", "-b", parsed.data.branch]);
      const response: WorkspaceGitActionResponse = WorkspaceGitActionResponseSchema.parse({
        branch: await currentGitBranch(selectedWorkspacePath.path),
        message: branchExists
          ? `Checked out ${parsed.data.branch}.`
          : `Created and checked out ${parsed.data.branch}.`,
        output,
      });
      return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("workspace_checkout_failed", errorMessage(error)),
        400,
      );
    }
  });

  app.post(apiPaths.workspaceCommitPush, async (c) => {
    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      CommitPushWorkspaceRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }

    try {
      const selectedWorkspacePath = await validateThreadWorkspacePath(
        workspacePath,
        parsed.data.workspacePath,
      );
      if (!selectedWorkspacePath.success) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("invalid_workspace_path", selectedWorkspacePath.error),
          400,
        );
      }

      await git(selectedWorkspacePath.path, ["add", "--all"]);
      const commitOutput = await git(selectedWorkspacePath.path, [
        "commit",
        "-m",
        parsed.data.message,
      ]);
      const branch = await currentGitBranch(selectedWorkspacePath.path);
      const upstream = await git(selectedWorkspacePath.path, [
        "rev-parse",
        "--abbrev-ref",
        "@{upstream}",
      ]).catch(() => null);
      const pushOutput = upstream
        ? await git(selectedWorkspacePath.path, ["push"])
        : branch
          ? await git(selectedWorkspacePath.path, ["push", "-u", "origin", branch])
          : await git(selectedWorkspacePath.path, ["push"]);
      const response: WorkspaceGitActionResponse = WorkspaceGitActionResponseSchema.parse({
        branch,
        message: "Committed and pushed workspace changes.",
        output: [commitOutput, pushOutput].filter(Boolean).join("\n"),
      });
      return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("workspace_commit_push_failed", errorMessage(error)),
        400,
      );
    }
  });

  app.post(apiPaths.workspaceTerminalSessions, async (c) => {
    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      WorkspaceTerminalStartRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }

    const selectedWorkspacePath = await validateThreadWorkspacePath(
      workspacePath,
      parsed.data.workspacePath,
    );
    if (!selectedWorkspacePath.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("invalid_workspace_path", selectedWorkspacePath.error),
        400,
      );
    }

    try {
      const session = createWorkspaceTerminalSession({
        cols: parsed.data.cols,
        cwd: selectedWorkspacePath.path,
        rows: parsed.data.rows,
      });
      workspaceTerminalSessions.set(session.sessionId, session);
      const response: WorkspaceTerminalSessionResponse =
        WorkspaceTerminalSessionResponseSchema.parse({
          cols: session.cols,
          rows: session.rows,
          sessionId: session.sessionId,
          startedAt: session.startedAt,
          workspacePath: session.workspacePath,
        });
      return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("workspace_terminal_start_failed", errorMessage(error)),
        400,
      );
    }
  });

  app.post(apiPaths.workspaceTailscaleServe, async (c) => {
    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      WorkspaceTailscaleServeRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }

    try {
      const servePreviewUrl =
        options.tailscaleServeForPreviewUrl ?? startTailscaleServeForPreviewUrl;
      const serve = await servePreviewUrl({ url: parsed.data.url });
      const response: WorkspaceTailscaleServeResponse =
        WorkspaceTailscaleServeResponseSchema.parse(serve);
      return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
    } catch (error) {
      const status = error instanceof TailscaleServeInvalidUrlError ? 400 : 502;
      const code =
        error instanceof TailscaleServeInvalidUrlError
          ? "invalid_tailscale_preview_url"
          : "tailscale_serve_failed";
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(code, errorMessage(error)),
        status,
      );
    }
  });

  app.get("/v1/workspace/terminal/sessions/:sessionId/output", async (c) => {
    const session = workspaceTerminalSessions.get(c.req.param("sessionId"));
    if (!session) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("workspace_terminal_not_found", "Terminal session was not found."),
        404,
      );
    }

    const since = Number(c.req.query("since") ?? "0");
    return secureJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      workspaceTerminalOutputResponse(session, since),
    );
  });

  app.get("/v1/workspace/terminal/sessions/:sessionId/output/stream", async (c) => {
    const session = workspaceTerminalSessions.get(c.req.param("sessionId"));
    if (!session) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("workspace_terminal_not_found", "Terminal session was not found."),
        404,
      );
    }

    const since = Number(c.req.query("since") ?? "0");
    const encoder = new TextEncoder();
    const secureSession = getSecureSessionForRequest(c, options.pairing, secureSessionsByTokenHash);
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let closed = false;
    let stopHeartbeat: ReturnType<typeof setInterval> | undefined;
    let unsubscribe = () => {};

    const closeStream = () => {
      if (closed) {
        return;
      }
      closed = true;
      if (stopHeartbeat) {
        clearInterval(stopHeartbeat);
        stopHeartbeat = undefined;
      }
      unsubscribe();
      if (streamController) {
        activeStreamControllers.delete(streamController);
        closeSseController(streamController);
      }
    };

    const send = (response: WorkspaceTerminalOutputResponse) => {
      if (closed || !streamController) {
        return;
      }
      if (!sendTerminalOutputSse(streamController, encoder, secureSession, response)) {
        closeStream();
        return;
      }
      if (response.exitedAt) {
        closeStream();
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        activeStreamControllers.add(controller);
        send(workspaceTerminalOutputResponse(session, since));
        if (session.exitedAt) {
          return;
        }
        unsubscribe = subscribeWorkspaceTerminalOutput(session, send);
        stopHeartbeat = setInterval(() => {
          if (!closed && streamController) {
            enqueueSseChunk(streamController, encoder.encode(": keep-alive\n\n"));
          }
        }, 30000);
      },
      cancel() {
        closeStream();
      },
    });

    return new Response(stream, {
      headers: {
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "content-type": "text/event-stream",
        "x-accel-buffering": "no",
      },
    });
  });

  app.post("/v1/workspace/terminal/sessions/:sessionId/input", async (c) => {
    const session = workspaceTerminalSessions.get(c.req.param("sessionId"));
    if (!session) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("workspace_terminal_not_found", "Terminal session was not found."),
        404,
      );
    }

    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      WorkspaceTerminalInputRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }

    if (session.exitedAt) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("workspace_terminal_closed", "Terminal session is closed."),
        409,
      );
    }

    session.child.write(parsed.data.data);
    return new Response(null, { status: 204 });
  });

  app.post("/v1/workspace/terminal/sessions/:sessionId/resize", async (c) => {
    const session = workspaceTerminalSessions.get(c.req.param("sessionId"));
    if (!session) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("workspace_terminal_not_found", "Terminal session was not found."),
        404,
      );
    }

    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      WorkspaceTerminalResizeRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }

    session.cols = parsed.data.cols;
    session.rows = parsed.data.rows;
    if (!session.exitedAt) {
      session.child.resize(parsed.data.cols, parsed.data.rows);
    }
    return new Response(null, { status: 204 });
  });

  app.delete("/v1/workspace/terminal/sessions/:sessionId", async (c) => {
    const session = workspaceTerminalSessions.get(c.req.param("sessionId"));
    if (session) {
      closeWorkspaceTerminalSession(session);
      workspaceTerminalSessions.delete(session.sessionId);
    }
    return new Response(null, { status: 204 });
  });

  app.get(apiPaths.models, async (c) => {
    try {
      const models = appServer ? await appServer.listModels() : fallbackModels();
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        ListModelsResponseSchema.parse({
          models: [...models.map(mapAppServerModel), ...externalProviderModels()],
        }),
      );
    } catch {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        ListModelsResponseSchema.parse({
          models: [...fallbackModels().map(mapAppServerModel), ...externalProviderModels()],
        }),
      );
    }
  });

  app.get(apiPaths.skills, async (c) => {
    try {
      const selectedWorkspacePath = await validateThreadWorkspacePath(
        workspacePath,
        c.req.query("workspacePath"),
      );
      if (!selectedWorkspacePath.success) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("invalid_workspace_path", selectedWorkspacePath.error),
          400,
        );
      }
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        ListSkillsResponseSchema.parse({
          skills: await listAvailableSkills({ workspacePath: selectedWorkspacePath.path }),
        }),
      );
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("skills_unavailable", errorMessage(error)),
        502,
      );
    }
  });

  app.get(apiPaths.codexPlugins, async (c) => {
    if (!appServer) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("unsupported", "Codex plugins require the app-server."),
        409,
      );
    }
    try {
      const selectedWorkspacePath = await validateThreadWorkspacePath(
        workspacePath,
        c.req.query("workspacePath"),
      );
      if (!selectedWorkspacePath.success) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("invalid_workspace_path", selectedWorkspacePath.error),
          400,
        );
      }
      const installedOnly = c.req.query("installed") === "true";
      const response = await appServer.listPlugins([selectedWorkspacePath.path], installedOnly);
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        CodexPluginListResponseSchema.parse(response),
      );
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("plugins_unavailable", errorMessage(error)),
        502,
      );
    }
  });

  app.get("/v1/codex/plugins/:pluginName", async (c) => {
    if (!appServer) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("unsupported", "Codex plugins require the app-server."),
        409,
      );
    }
    const parsed = CodexPluginRequestSchema.safeParse({
      pluginName: c.req.param("pluginName"),
      marketplacePath: c.req.query("marketplacePath") || undefined,
      remoteMarketplaceName: c.req.query("remoteMarketplaceName") || undefined,
    });
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }
    try {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        CodexPluginDetailResponseSchema.parse(await appServer.readPlugin(parsed.data)),
      );
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("plugin_unavailable", errorMessage(error)),
        502,
      );
    }
  });

  app.post(apiPaths.codexPluginInstall, async (c) => {
    if (!appServer) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("unsupported", "Codex plugin installation requires the app-server."),
        409,
      );
    }
    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      CodexPluginRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }
    try {
      await appServer.installPlugin(parsed.data);
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        CodexPluginMutationResponseSchema.parse({
          ok: true,
          message: `Installed ${parsed.data.pluginName}.`,
        }),
      );
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("plugin_install_failed", errorMessage(error)),
        502,
      );
    }
  });

  app.delete("/v1/codex/plugins/:pluginId", async (c) => {
    if (!appServer) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("unsupported", "Codex plugin removal requires the app-server."),
        409,
      );
    }
    const pluginId = c.req.param("pluginId").trim();
    if (!pluginId) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("invalid_request", "Plugin id is required."),
        400,
      );
    }
    try {
      await appServer.uninstallPlugin(pluginId);
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        CodexPluginMutationResponseSchema.parse({ ok: true, message: `Uninstalled ${pluginId}.` }),
      );
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("plugin_uninstall_failed", errorMessage(error)),
        502,
      );
    }
  });

  app.get(apiPaths.codexApps, async (c) => {
    if (!appServer) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("unsupported", "Codex apps require the app-server."),
        409,
      );
    }
    try {
      const response = await appServer.listApps({
        cursor: c.req.query("cursor") || null,
        forceRefetch: c.req.query("forceRefetch") === "true",
        limit: 100,
      });
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        CodexAppsListResponseSchema.parse(response),
      );
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("apps_unavailable", errorMessage(error)),
        502,
      );
    }
  });

  app.get(apiPaths.workspaceFiles, async (c) => {
    try {
      const selectedWorkspacePath = await validateThreadWorkspacePath(
        workspacePath,
        c.req.query("workspacePath"),
      );
      if (!selectedWorkspacePath.success) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("invalid_workspace_path", selectedWorkspacePath.error),
          400,
        );
      }

      const query = c.req.query("query")?.trim() ?? "";
      const directoryPath = normalizeWorkspaceDirectoryPath(c.req.query("directory") ?? "");
      if (!directoryPath.success) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("invalid_workspace_file_path", directoryPath.error),
          400,
        );
      }
      const response: ListWorkspaceFilesResponse = ListWorkspaceFilesResponseSchema.parse({
        directory: directoryPath.path,
        files: await listWorkspaceFiles(selectedWorkspacePath.path, query, directoryPath.path),
        parentDirectory: parentWorkspaceDirectory(directoryPath.path),
        query,
        workspacePath: selectedWorkspacePath.path,
      });
      return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("workspace_files_unavailable", errorMessage(error)),
        502,
      );
    }
  });

  app.get(apiPaths.workspaceFileContent, async (c) => {
    try {
      const selectedWorkspacePath = await validateThreadWorkspacePath(
        workspacePath,
        c.req.query("workspacePath"),
      );
      if (!selectedWorkspacePath.success) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("invalid_workspace_path", selectedWorkspacePath.error),
          400,
        );
      }

      const requestedPath = c.req.query("path")?.trim();
      if (!requestedPath) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("missing_workspace_file_path", "Workspace file path is required."),
          400,
        );
      }

      const file = await readWorkspaceFileContent(selectedWorkspacePath.path, requestedPath);
      if (!file.success) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError(file.code, file.error),
          file.status,
        );
      }

      const response: WorkspaceFileContentResponse = WorkspaceFileContentResponseSchema.parse({
        workspacePath: selectedWorkspacePath.path,
        ...file.content,
      });
      return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("workspace_file_unavailable", errorMessage(error)),
        502,
      );
    }
  });

  app.put(apiPaths.workspaceFileContent, async (c) => {
    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      UpdateWorkspaceFileContentRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }

    try {
      const selectedWorkspacePath = await validateThreadWorkspacePath(
        workspacePath,
        parsed.data.workspacePath,
      );
      if (!selectedWorkspacePath.success) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("invalid_workspace_path", selectedWorkspacePath.error),
          400,
        );
      }

      const file = await updateWorkspaceFileContent(selectedWorkspacePath.path, parsed.data);
      if (!file.success) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError(file.code, file.error),
          file.status,
        );
      }

      const response: WorkspaceFileContentResponse = WorkspaceFileContentResponseSchema.parse({
        workspacePath: selectedWorkspacePath.path,
        ...file.content,
      });
      return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("workspace_file_update_unavailable", errorMessage(error)),
        502,
      );
    }
  });

  app.get(apiPaths.rateLimits, async (c) => {
    if (!appServer) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        RateLimitsResponseSchema.parse({ buckets: [] }),
      );
    }

    try {
      const rateLimits = await appServer.readRateLimits();
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        RateLimitsResponseSchema.parse({ buckets: normalizeRateLimitBuckets(rateLimits) }),
      );
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("rate_limits_unavailable", errorMessage(error)),
        502,
      );
    }
  });

  app.post(apiPaths.imageAttachments, async (c) => {
    let body: Record<string, unknown>;
    try {
      body = await c.req.parseBody({ all: true });
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("invalid_multipart", errorMessage(error)),
        400,
      );
    }

    const files = Object.values(body).flatMap((value) =>
      Array.isArray(value) ? value : value ? [value] : [],
    );
    const imageFiles = files.filter(isUploadedFile).slice(0, 6);
    if (imageFiles.length === 0) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("missing_image", "Upload at least one image file."),
        400,
      );
    }

    try {
      const attachments = await Promise.all(imageFiles.map(saveUploadedImageAttachment));
      relayDebugLog("image_attachment.uploaded", {
        count: attachments.length,
        names: attachments.map((attachment) => attachment.name),
      });
      const response: ImageAttachmentUploadResponse = ImageAttachmentUploadResponseSchema.parse({
        attachments,
      });
      return secureJson(c, options.pairing, secureSessionsByTokenHash, response, 201);
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("image_upload_failed", errorMessage(error)),
        400,
      );
    }
  });

  app.post(apiPaths.fileAttachments, async (c) => {
    let body: Record<string, unknown>;
    try {
      body = await c.req.parseBody({ all: true });
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("invalid_multipart", errorMessage(error)),
        400,
      );
    }

    const files = Object.values(body).flatMap((value) =>
      Array.isArray(value) ? value : value ? [value] : [],
    );
    const uploadedFiles = files.filter(isUploadedFile).slice(0, 6);
    if (uploadedFiles.length === 0) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("missing_file", "Upload at least one file."),
        400,
      );
    }

    try {
      const attachments = await Promise.all(uploadedFiles.map(saveUploadedFileAttachment));
      relayDebugLog("file_attachment.uploaded", {
        count: attachments.length,
        names: attachments.map((attachment) => attachment.name),
      });
      const response: FileAttachmentUploadResponse = FileAttachmentUploadResponseSchema.parse({
        attachments,
      });
      return secureJson(c, options.pairing, secureSessionsByTokenHash, response, 201);
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("file_upload_failed", errorMessage(error)),
        400,
      );
    }
  });

  app.get("/v1/attachments/images/:attachmentId", async (c) => {
    const attachmentId = c.req.param("attachmentId");
    const filePath = uploadedImagePathFromId(attachmentId);
    if (!filePath) {
      relayDebugLog("image_attachment.rejected", {
        attachmentId,
        reason: "invalid_id",
        userAgent: c.req.header("user-agent"),
      });
      return c.json(apiError("not_found", "Image attachment not found."), 404);
    }

    if (!existsSync(filePath)) {
      relayDebugLog("image_attachment.rejected", {
        attachmentId,
        reason: "missing_file",
        userAgent: c.req.header("user-agent"),
      });
      return c.json(apiError("not_found", "Image attachment not found."), 404);
    }

    const fileStat = statSync(filePath);
    if (!fileStat.isFile() || fileStat.size === 0) {
      relayDebugLog("image_attachment.rejected", {
        attachmentId,
        reason: fileStat.isFile() ? "empty_file" : "not_file",
        userAgent: c.req.header("user-agent"),
      });
      return c.json(apiError("not_found", "Image attachment not found."), 404);
    }
    const imageBytes = await readFile(filePath);
    relayDebugLog("image_attachment.served", {
      attachmentId,
      mimeType: imageMimeType(filePath),
      size: imageBytes.length,
      userAgent: c.req.header("user-agent"),
    });
    return new Response(imageBytes, {
      headers: {
        "cache-control": "private, max-age=31536000, immutable",
        "content-length": String(imageBytes.length),
        "content-type": imageMimeType(filePath),
      },
    });
  });

  app.get(apiPaths.threads, async (c) => {
    const providerThreads = await Promise.all(
      (await listExternalProviderThreads()).map((thread) => resolveSyncedThread(thread, "relay")),
    );
    if (appServer) {
      try {
        const appServerThreads = await appServer.listThreads();
        const syncedAppServerThreads = await Promise.all(
          appServerThreads.map((thread) =>
            resolveSyncedThread(
              rememberAppServerThread(threads, thread),
              relaySyncRuntimeMode === "shared_live" ? "shared" : "desktop",
            ),
          ),
        );
        const response: ListThreadsResponse = ListThreadsResponseSchema.parse({
          threads: [...syncedAppServerThreads, ...providerThreads],
          source: "app-server",
        });
        return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
      } catch {
        // Fall through to in-memory threads so tests and offline development keep working.
      }
    }

    const response: ListThreadsResponse = ListThreadsResponseSchema.parse({
      threads: [
        ...(await Promise.all(
          sortedThreads(threads)
            .filter((thread) => !parsePrefixedThreadId(thread.id))
            .map((thread) =>
              resolveSyncedThread(
                thread,
                thread.runtimeOwner ??
                  (appServer
                    ? relaySyncRuntimeMode === "shared_live"
                      ? "shared"
                      : "desktop"
                    : "relay"),
              ),
            ),
        )),
        ...providerThreads,
      ],
      source: "memory",
    });

    return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
  });

  app.get(apiPaths.archivedThreads, async (c) => {
    if (!appServer) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("unsupported", "Archived thread history requires the Codex app-server."),
        409,
      );
    }
    try {
      const archivedThreads = await appServer.listArchivedThreads();
      const syncedArchivedThreads = await Promise.all(
        archivedThreads.map((thread) =>
          resolveSyncedThread(
            mapAppServerThread(thread),
            relaySyncRuntimeMode === "shared_live" ? "shared" : "desktop",
          ),
        ),
      );
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        ListThreadsResponseSchema.parse({
          threads: syncedArchivedThreads,
          source: "app-server",
        }),
      );
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("archive_history_unavailable", errorMessage(error)),
        502,
      );
    }
  });

  app.patch("/v1/threads/:threadId", async (c) => {
    const threadId = c.req.param("threadId");
    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      RenameThreadRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }
    const knownThread = await ensureKnownThread({
      appServer,
      messagesByThreadId,
      threadId,
      threads,
    });
    if (!knownThread) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("not_found", `Thread ${threadId} is not known to this server.`),
        404,
      );
    }
    if (!appServer || parsePrefixedThreadId(threadId)) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("unsupported", "Thread rename requires a Codex app-server thread."),
        409,
      );
    }

    try {
      await appServer.setThreadName({ name: parsed.data.name, threadId });
      const thread = updateThread(threads, messagesByThreadId, threadId, {
        title: parsed.data.name,
      });
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        ThreadMutationResponseSchema.parse({ thread }),
      );
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("rename_unavailable", errorMessage(error)),
        502,
      );
    }
  });

  app.post("/v1/threads/:threadId/fork", async (c) => {
    const threadId = c.req.param("threadId");
    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      ForkThreadRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }
    const knownThread = await ensureKnownThread({
      appServer,
      messagesByThreadId,
      threadId,
      threads,
    });
    if (!knownThread) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("not_found", `Thread ${threadId} is not known to this server.`),
        404,
      );
    }
    if (!appServer || parsePrefixedThreadId(threadId)) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("unsupported", "Thread fork requires a Codex app-server thread."),
        409,
      );
    }

    try {
      const forkedThread = await appServer.forkThread({
        lastTurnId: parsed.data.lastTurnId ?? null,
        threadId,
      });
      const thread = rememberAppServerThread(threads, forkedThread);
      const messages = mapAppServerMessages(forkedThread);
      messagesByThreadId.set(thread.id, messages);
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        CreateThreadResponseSchema.parse({ messages, thread }),
        201,
      );
    } catch (error) {
      const message = errorMessage(error);
      const status = /not found|no rollout found/i.test(message) ? 404 : 502;
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(status === 404 ? "not_found" : "fork_unavailable", message),
        status,
      );
    }
  });

  app.post("/v1/threads/:threadId/review", async (c) => {
    const threadId = c.req.param("threadId");
    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      ReviewThreadRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }
    const knownThread = await ensureKnownThread({
      appServer,
      messagesByThreadId,
      threadId,
      threads,
    });
    if (!knownThread) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("not_found", `Thread ${threadId} is not known to this server.`),
        404,
      );
    }
    if (!appServer || parsePrefixedThreadId(threadId)) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("unsupported", "Code review requires a Codex app-server thread."),
        409,
      );
    }

    try {
      const result = await appServer.startReview({
        delivery: parsed.data.delivery,
        target: parsed.data.target,
        threadId,
      });
      const reviewThreadId = result.reviewThreadId ?? threadId;
      let thread: ThreadSummary;
      let messages: ChatMessage[];
      try {
        const reviewThread = await appServer.readThread(reviewThreadId, { includeTurns: true });
        thread = rememberAppServerThread(threads, reviewThread);
        messages = mapAppServerMessages(reviewThread);
      } catch (error) {
        if (reviewThreadId !== threadId) {
          throw error;
        }
        thread = updateThread(threads, messagesByThreadId, threadId, {
          activeTurnOrigin: "relay",
          state: "running",
        });
        messages = messagesByThreadId.get(threadId) ?? [];
      }
      messagesByThreadId.set(reviewThreadId, messages);
      activeAppServerTurnIdsByThreadId.set(reviewThreadId, result.turn.id);
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        ReviewThreadResponseSchema.parse({
          messages,
          reviewThreadId,
          thread,
          turnId: result.turn.id,
        }),
        201,
      );
    } catch (error) {
      const message = errorMessage(error);
      const status = /active|in progress|running/i.test(message) ? 409 : 502;
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("review_unavailable", message),
        status,
      );
    }
  });

  app.post("/v1/threads/:threadId/unarchive", async (c) => {
    const threadId = c.req.param("threadId");
    if (!appServer || parsePrefixedThreadId(threadId)) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("unsupported", "Thread restore requires a Codex app-server thread."),
        409,
      );
    }
    try {
      const restoredThread = await appServer.unarchiveThread({ threadId });
      const thread = rememberAppServerThread(threads, restoredThread);
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        ThreadMutationResponseSchema.parse({ thread }),
      );
    } catch (error) {
      const message = errorMessage(error);
      const status = /not found|no rollout found/i.test(message) ? 404 : 502;
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(status === 404 ? "not_found" : "restore_unavailable", message),
        status,
      );
    }
  });

  app.delete("/v1/threads/:threadId/permanent", async (c) => {
    const threadId = c.req.param("threadId");
    if (!appServer || parsePrefixedThreadId(threadId)) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("unsupported", "Permanent delete requires a Codex app-server thread."),
        409,
      );
    }
    try {
      await appServer.deleteThread({ threadId });
      threads.delete(threadId);
      messagesByThreadId.delete(threadId);
      activeAppServerTurnIdsByThreadId.delete(threadId);
      queuedInputsByThreadId.delete(threadId);
      steeringThreads.delete(threadId);
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        DeleteThreadResponseSchema.parse({ deletedThreadId: threadId }),
      );
    } catch (error) {
      const message = errorMessage(error);
      const status = /not found|no rollout found/i.test(message) ? 404 : 502;
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(status === 404 ? "not_found" : "delete_unavailable", message),
        status,
      );
    }
  });

  app.delete("/v1/threads/:threadId", async (c) => {
    const threadId = c.req.param("threadId");
    if (parsePrefixedThreadId(threadId)) {
      // Provider transcripts stay on disk (relay does not own them); archiving
      // only clears the relay-side record so the list hides pending duplicates.
      threads.delete(threadId);
      messagesByThreadId.delete(threadId);
      const response: ArchiveThreadResponse = ArchiveThreadResponseSchema.parse({
        archivedThreadId: threadId,
        threads: [
          ...sortedThreads(threads).filter((thread) => !parsePrefixedThreadId(thread.id)),
          ...(await listExternalProviderThreads()).filter((thread) => thread.id !== threadId),
        ],
        source: "memory",
      });
      return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
    }
    if (appServer) {
      try {
        await appServer.archiveThread({ threadId });
        threads.delete(threadId);
        messagesByThreadId.delete(threadId);
        activeAppServerTurnIdsByThreadId.delete(threadId);
        queuedInputsByThreadId.delete(threadId);
        steeringThreads.delete(threadId);

        const appServerThreads = await appServer.listThreads();
        const response: ArchiveThreadResponse = ArchiveThreadResponseSchema.parse({
          archivedThreadId: threadId,
          threads: appServerThreads.map((thread) => rememberAppServerThread(threads, thread)),
          source: "app-server",
        });
        return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
      } catch (error) {
        const message = errorMessage(error);
        const status = /not found|no rollout found/i.test(message) ? 404 : 502;
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError(status === 404 ? "not_found" : "archive_unavailable", message),
          status,
        );
      }
    }

    if (!threads.has(threadId)) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("not_found", `Thread ${threadId} is not known to this server.`),
        404,
      );
    }

    threads.delete(threadId);
    liveThreads.delete(threadId);
    messagesByThreadId.delete(threadId);
    queuedInputsByThreadId.delete(threadId);
    steeringThreads.delete(threadId);
    const response: ArchiveThreadResponse = ArchiveThreadResponseSchema.parse({
      archivedThreadId: threadId,
      threads: sortedThreads(threads),
      source: "memory",
    });
    return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
  });

  app.get("/v1/threads/:threadId", async (c) => {
    const threadId = c.req.param("threadId");
    const requestedSyncProtocol = c.req.query("syncProtocol");
    const syncSnapshotRequested = requestedSyncProtocol === "1";
    const requestedBarrierSeq = Number(c.req.query("barrierSeq"));
    const requestedRuntimeId = c.req.query("runtimeId");
    if (
      (requestedSyncProtocol !== undefined && !syncSnapshotRequested) ||
      (syncSnapshotRequested &&
        (!Number.isSafeInteger(requestedBarrierSeq) ||
          requestedBarrierSeq < 0 ||
          !requestedRuntimeId))
    ) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(
          "invalid_sync_snapshot",
          "A stream snapshot requires syncProtocol=1, a non-negative barrierSeq, and runtimeId.",
        ),
        400,
      );
    }
    if (
      syncSnapshotRequested &&
      (!options.relayStateStore || !runtimeEventProjector || !appServerEventMapper || !appServer)
    ) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(
          "sync_snapshot_unavailable",
          "A barrier snapshot requires the persistent Codex app-server projector.",
        ),
        409,
      );
    }
    if (syncSnapshotRequested && requestedRuntimeId !== relayRuntimeId) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(
          "sync_snapshot_runtime_mismatch",
          "The requested stream runtime is no longer active.",
        ),
        409,
      );
    }
    if (!parsePrefixedThreadId(threadId) && appServerThreadSubscriptions) {
      try {
        await appServerThreadSubscriptions.prewarm(threadId);
      } catch (error) {
        relayDebugLog("thread.detail.subscription_failed", {
          error: errorMessage(error),
          threadId,
        });
      }
    }
    const latestSnapshotSeq = options.relayStateStore
      ? await options.relayStateStore.latestSeq()
      : undefined;
    if (
      syncSnapshotRequested &&
      latestSnapshotSeq !== undefined &&
      requestedBarrierSeq > latestSnapshotSeq
    ) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("sync_snapshot_barrier_ahead", "The requested stream barrier is not available."),
        409,
      );
    }
    const streamCursor = options.relayStateStore
      ? {
          runtimeId: relayRuntimeId,
          snapshotSeq: syncSnapshotRequested ? requestedBarrierSeq : latestSnapshotSeq,
        }
      : {};
    const detailStartedAt = Date.now();
    relayDebugLog("thread.detail.requested", {
      threadId,
    });
    if (parsePrefixedThreadId(threadId)) {
      if (syncSnapshotRequested) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError(
            "sync_snapshot_unsupported",
            "Barrier snapshots are only available for Codex app-server threads.",
          ),
          409,
        );
      }
      const providerThread = await readExternalProviderThread(threadId);
      if (!providerThread) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("not_found", `Thread ${threadId} is not known to this server.`),
          404,
        );
      }
      providerThread.thread = await resolveSyncedThread(providerThread.thread, "relay");
      relayDebugLog("thread.detail.responded", {
        durationMs: Date.now() - detailStartedAt,
        messageCount: providerThread.messages.length,
        state: providerThread.thread.state,
        threadId,
      });
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        threadDetailResponse({
          thread: providerThread.thread,
          messages: providerThread.messages,
          pendingInputRequests: pendingInputRequestsForThread(pendingApprovals, threadId),
          ...streamCursor,
        }),
      );
    }
    const knownThread = threads.get(threadId);
    const wasKnownRunning =
      (knownThread?.state === "running" && knownThread.activeTurnOrigin !== "external") ||
      activeAppServerTurnIdsByThreadId.has(threadId);
    if (appServer) {
      try {
        const thread = await appServer.readThread(threadId, {
          includeTurns: syncSnapshotRequested,
        });
        const mappedThread = rememberAppServerThread(threads, thread);
        const cachedMessages = (messagesByThreadId.get(threadId) ?? []).filter(
          (message) => !isRolloutLiveMessage(message),
        );
        let loadedMessages = false;
        let messages = cachedMessages;
        let responseThread = preserveKnownRunningThreadState(mappedThread, wasKnownRunning);

        const rolloutHistory = readRolloutThreadMessages(threadId, workspacePath);
        if (syncSnapshotRequested) {
          messages = mergeThreadMessagePages(
            mapAppServerBarrierSnapshotMessages(thread),
            cachedMessages,
          );
          messagesByThreadId.set(threadId, messages);
          loadedMessages = true;
        } else if (rolloutHistory.messages.length > 0) {
          messages = mergeThreadMessagePages(rolloutHistory.messages, cachedMessages);
          responseThread = rememberRolloutThreadMessages(
            threads,
            responseThread,
            messages,
            rolloutHistory.messageCountLowerBound,
          );
          responseThread = preserveKnownRunningThreadState(responseThread, wasKnownRunning);
          responseThread = withRolloutActiveTurn(
            responseThread,
            rolloutHistory.activeTurnStartedAt,
          );
          threads.set(threadId, responseThread);
          messagesByThreadId.set(threadId, messages);
          loadedMessages = true;
        } else if (cachedMessages.length > 0) {
          messages = dedupeThreadMessages(cachedMessages);
          if (messages.length !== cachedMessages.length) {
            messagesByThreadId.set(threadId, messages);
          }
          loadedMessages = true;
        }

        if (!loadedMessages && responseThread.state !== "running") {
          const threadWithTurns = await appServer.readThread(threadId, {
            includeTurns: true,
          });
          responseThread = rememberAppServerThread(threads, threadWithTurns);
          messages = mergeAppServerMessagesWithLocalStatus(
            mapAppServerMessages(threadWithTurns),
            cachedMessages,
          );
          messagesByThreadId.set(threadId, messages);
          loadedMessages = true;
        } else if (!loadedMessages) {
          scheduleAppServerHistoryLoad(threadId, cachedMessages);
        }

        responseThread = await resolveSyncedThread(
          responseThread,
          relaySyncRuntimeMode === "shared_live" ? "shared" : "desktop",
        );
        const response = threadDetailResponse({
          thread: responseThread,
          messages,
          pendingInputRequests: pendingInputRequestsForThread(pendingApprovals, threadId),
          ...streamCursor,
        });
        relayDebugLog("thread.detail.responded", {
          durationMs: Date.now() - detailStartedAt,
          loadedMessages,
          messageCount: messages.length,
          state: responseThread.state,
          threadId,
        });
        return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
      } catch (caught) {
        relayDebugLog("thread.detail.app_server_failed", {
          error: caught instanceof Error ? caught.message : String(caught),
          threadId,
        });
        if (syncSnapshotRequested) {
          return secureJson(
            c,
            options.pairing,
            secureSessionsByTokenHash,
            apiError("sync_snapshot_failed", errorMessage(caught)),
            502,
          );
        }
        // Fall through to active in-memory threads.
      }
    }

    const cachedMessages = (messagesByThreadId.get(threadId) ?? []).filter(
      (message) => !isRolloutLiveMessage(message),
    );
    const rolloutHistory = readRolloutThreadMessages(threadId, workspacePath);
    const baseThread =
      threads.get(threadId) ??
      knownThread ??
      (rolloutHistory.rolloutPath
        ? rolloutThreadMetadata(threadId, workspacePath, rolloutHistory.rolloutPath, [
            ...rolloutHistory.messages,
            ...cachedMessages,
          ])
        : undefined);
    if (baseThread && (cachedMessages.length > 0 || rolloutHistory.messages.length > 0)) {
      const messages =
        rolloutHistory.messages.length > 0
          ? mergeThreadMessagePages(rolloutHistory.messages, cachedMessages)
          : dedupeThreadMessages(cachedMessages);
      let responseThread = rememberRolloutThreadMessages(
        threads,
        baseThread,
        messages,
        rolloutHistory.messageCountLowerBound,
      );
      responseThread = withRolloutActiveTurn(responseThread, rolloutHistory.activeTurnStartedAt);
      responseThread = await resolveSyncedThread(
        responseThread,
        responseThread.runtimeOwner ??
          (relaySyncRuntimeMode === "shared_live" ? "shared" : "desktop"),
      );
      threads.set(threadId, responseThread);
      messagesByThreadId.set(threadId, messages);
      const response = threadDetailResponse({
        thread: responseThread,
        messages,
        pendingInputRequests: pendingInputRequestsForThread(pendingApprovals, threadId),
        ...streamCursor,
      });
      relayDebugLog("thread.detail.responded", {
        durationMs: Date.now() - detailStartedAt,
        fastPath: "rollout",
        loadedMessages: true,
        messageCount: messages.length,
        state: responseThread.state,
        threadId,
      });
      return secureJson(c, options.pairing, secureSessionsByTokenHash, response);
    }

    const rawThread = threads.get(threadId);
    const thread = rawThread
      ? await resolveSyncedThread(
          rawThread,
          rawThread.runtimeOwner ??
            (parsePrefixedThreadId(threadId)
              ? "relay"
              : relaySyncRuntimeMode === "shared_live"
                ? "shared"
                : "desktop"),
        )
      : undefined;
    if (!thread) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("not_found", `Thread ${threadId} is not known to this server.`),
        404,
      );
    }

    return secureJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      threadDetailResponse({
        thread,
        messages: messagesByThreadId.get(threadId) ?? [],
        pendingInputRequests: pendingInputRequestsForThread(pendingApprovals, threadId),
        ...streamCursor,
      }),
    );
  });

  app.get("/v1/threads/:threadId/messages/:messageId/details/:field", async (c) => {
    const threadId = c.req.param("threadId");
    const messageId = c.req.param("messageId");
    const parsedField = ThreadMessageDetailFieldSchema.safeParse(c.req.param("field"));
    if (!parsedField.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("invalid_request", "Message detail field must be output or patch."),
        400,
      );
    }

    let appServerThreadFound = false;
    if (appServer) {
      try {
        const thread = await appServer.readThread(threadId);
        appServerThreadFound = true;
        const detail = appServerThreadMessageDetail(thread, messageId, parsedField.data);
        if (detail.found) {
          return secureJson(
            c,
            options.pairing,
            secureSessionsByTokenHash,
            threadMessageDetailResponse(messageId, parsedField.data, detail.value),
          );
        }
      } catch {
        // Fall through to active in-memory threads.
      }
    }

    const localDetail = threads.has(threadId)
      ? localThreadMessageDetail(
          messagesByThreadId.get(threadId) ?? [],
          messageId,
          parsedField.data,
        )
      : { found: false as const };
    if (localDetail.found) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        threadMessageDetailResponse(messageId, parsedField.data, localDetail.value),
      );
    }

    if (!appServerThreadFound && !threads.has(threadId)) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("not_found", `Thread ${threadId} is not known to this server.`),
        404,
      );
    }

    return secureJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      apiError("not_found", `Message detail ${parsedField.data} is not available.`),
      404,
    );
  });

  app.get("/v1/threads/:threadId/input", async (c) => {
    const threadId = c.req.param("threadId");
    const thread = await ensureKnownThread({
      appServer,
      threadId,
      messagesByThreadId,
      threads,
    });
    if (!thread) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("not_found", `Thread ${threadId} is not known to this server.`),
        404,
      );
    }

    const inputs = threadCommandSequencer
      ? (await listPersistentThreadQueue(threadId)).map(persistedQueuedInputSummary)
      : (queuedInputsByThreadId.get(threadId) ?? []).map(queuedThreadInputSummary);
    return secureJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      ListQueuedThreadInputsResponseSchema.parse({
        inputs,
        queueLength: inputs.length,
      }),
    );
  });

  const threadPresenceSnapshot = (threadId: string, selfClientId?: string) => {
    const runtimePresenceClientId = `verified-shared-runtime:${relayRuntimeId}`;
    if (relaySyncRuntimeMode === "shared_live" && appServer?.isConnected()) {
      threadPresence.upsert({
        clientId: runtimePresenceClientId,
        evidence: "runtime_connected",
        threadId,
      });
    } else {
      threadPresence.remove(threadId, runtimePresenceClientId);
    }
    return ThreadPresenceResponseSchema.parse({
      presence: threadPresence.list(threadId),
      selfClientId,
    });
  };

  app.get("/v1/threads/:threadId/presence", async (c) => {
    const threadId = c.req.param("threadId");
    const thread = await ensureKnownThread({
      appServer,
      threadId,
      messagesByThreadId,
      threads,
    });
    if (!thread) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("not_found", `Thread ${threadId} is not known to this server.`),
        404,
      );
    }
    return secureJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      threadPresenceSnapshot(threadId, await authenticatedClientIdForRequest(c)),
    );
  });

  app.post("/v1/threads/:threadId/presence", async (c) => {
    const threadId = c.req.param("threadId");
    const thread = await ensureKnownThread({
      appServer,
      threadId,
      messagesByThreadId,
      threads,
    });
    if (!thread) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("not_found", `Thread ${threadId} is not known to this server.`),
        404,
      );
    }
    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      ThreadPresenceHeartbeatRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }
    const clientId = await authenticatedClientIdForRequest(c);
    threadPresence.upsert({
      clientId,
      evidence: "client_heartbeat",
      lastConfirmedSeq: parsed.data.lastConfirmedSeq,
      state: parsed.data.state,
      threadId,
    });
    return secureJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      threadPresenceSnapshot(threadId, clientId),
    );
  });

  app.delete("/v1/threads/:threadId/presence", async (c) => {
    const threadId = c.req.param("threadId");
    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      ThreadPresenceRemoveRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }
    const clientId = await authenticatedClientIdForRequest(c);
    threadPresence.remove(threadId, clientId);
    return secureJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      threadPresenceSnapshot(threadId, clientId),
    );
  });

  app.get("/v1/threads/:threadId/context-window", async (c) => {
    const threadId = c.req.param("threadId");
    const result = readLatestContextWindowUsage({ threadId });
    return secureJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      ThreadContextWindowResponseSchema.parse({
        rolloutPath: result.rolloutPath,
        threadId,
        usage: result.usage,
      }),
    );
  });

  app.get("/v1/threads/:threadId/goal", async (c) => {
    const threadId = c.req.param("threadId");
    if (!appServer) {
      const thread = threads.get(threadId);
      if (!thread) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("not_found", `Thread ${threadId} is not known to this server.`),
          404,
        );
      }
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        ThreadGoalResponseSchema.parse({ goal: thread.goal ?? null, thread }),
      );
    }

    try {
      const thread = rememberAppServerThread(
        threads,
        await appServer.readThread(threadId, { includeTurns: false }),
      );
      const goal = mapAppServerThreadGoal(await appServer.getThreadGoal({ threadId }));
      const threadWithGoal = rememberThreadGoal(threads, thread, goal);
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        ThreadGoalResponseSchema.parse({ goal, thread: threadWithGoal }),
      );
    } catch (error) {
      const message = errorMessage(error);
      const status = /not found|no rollout found/i.test(message) ? 404 : 502;
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(status === 404 ? "not_found" : "goal_unavailable", message),
        status,
      );
    }
  });

  app.post("/v1/threads/:threadId/goal", async (c) => {
    const threadId = c.req.param("threadId");
    if (!appServer) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("unsupported", "Thread goals require the Codex app-server."),
        409,
      );
    }

    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      UpdateThreadGoalRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }

    try {
      const body: UpdateThreadGoalRequest = parsed.data;
      const thread = rememberAppServerThread(
        threads,
        await appServer.readThread(threadId, { includeTurns: false }),
      );
      const goal = mapAppServerThreadGoal(
        await appServer.setThreadGoal({
          threadId,
          objective: body.objective,
          status: body.status,
          tokenBudget: body.tokenBudget,
        }),
      );
      const threadWithGoal = rememberThreadGoal(threads, thread, goal);
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        ThreadGoalResponseSchema.parse({ goal, thread: threadWithGoal }),
      );
    } catch (error) {
      const message = errorMessage(error);
      const status = /not found|no rollout found/i.test(message) ? 404 : 502;
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(status === 404 ? "not_found" : "goal_unavailable", message),
        status,
      );
    }
  });

  app.delete("/v1/threads/:threadId/goal", async (c) => {
    const threadId = c.req.param("threadId");
    if (!appServer) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("unsupported", "Thread goals require the Codex app-server."),
        409,
      );
    }

    try {
      const thread = rememberAppServerThread(
        threads,
        await appServer.readThread(threadId, { includeTurns: false }),
      );
      await appServer.clearThreadGoal({ threadId });
      const threadWithoutGoal = rememberThreadGoal(threads, thread, null);
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        ThreadGoalResponseSchema.parse({ goal: null, thread: threadWithoutGoal }),
      );
    } catch (error) {
      const message = errorMessage(error);
      const status = /not found|no rollout found/i.test(message) ? 404 : 502;
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(status === 404 ? "not_found" : "goal_unavailable", message),
        status,
      );
    }
  });

  app.get("/openapi.json", (c) =>
    secureJson(c, options.pairing, secureSessionsByTokenHash, createOpenApiDocument()),
  );

  app.post("/v1/approvals/:approvalId", async (c) => {
    const approvalId = c.req.param("approvalId");
    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      ResolveApprovalRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }

    const clientId = await authenticatedClientIdForRequest(c);
    const decisionValue = {
      answers: parsed.data.answers ?? [],
      decision: parsed.data.decision,
    };
    const pending = pendingApprovals.get(approvalId);
    if (!pending) {
      const claim = approvalClaims.claimApproval(approvalId, clientId);
      if (claim.kind === "conflict") {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("approval_claimed", "Another client is already handling this approval."),
          409,
        );
      }
      if (claim.kind === "expired") {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("approval_expired", "This approval request expired after Relay restarted."),
          410,
        );
      }
      if (claim.kind === "resolved") {
        const repeated = approvalClaims.resolveApproval(approvalId, clientId, decisionValue);
        if (repeated.kind === "conflict") {
          return secureJson(
            c,
            options.pairing,
            secureSessionsByTokenHash,
            apiError("approval_decision_conflict", "This approval was resolved differently."),
            409,
          );
        }
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          ResolveApprovalResponseSchema.parse({ ok: true }),
        );
      }
      const inFlight = resolvedApprovals.get(approvalId);
      if (claim.kind === "claimed" && inFlight) {
        await inFlight.promise;
        const repeated = approvalClaims.resolveApproval(approvalId, clientId, decisionValue);
        if (repeated.kind === "conflict") {
          return secureJson(
            c,
            options.pairing,
            secureSessionsByTokenHash,
            apiError("approval_decision_conflict", "This approval was resolved differently."),
            409,
          );
        }
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          ResolveApprovalResponseSchema.parse({ ok: true }),
        );
      }
      if (claim.kind === "claimed") {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("approval_in_progress", "This client is already handling the approval."),
          409,
        );
      }
      const legacyResolved = resolvedApprovals.get(approvalId);
      if (legacyResolved) {
        await legacyResolved.promise;
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          ResolveApprovalResponseSchema.parse({ ok: true }),
        );
      }
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("not_found", "This approval request is no longer pending."),
        404,
      );
    }

    const access = await threadWriteAccess(pending.threadId);
    if (!access.writable) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("desktop_thread_read_only", access.reason),
        409,
      );
    }
    approvalClaims.registerPending({
      approvalId,
      metadata: { threadId: pending.threadId, turnId: pending.turnId ?? null },
    });
    const claim = approvalClaims.claimApproval(approvalId, clientId);
    if (claim.kind === "conflict") {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("approval_claimed", "Another client is already handling this approval."),
        409,
      );
    }
    if (claim.kind !== "claimed") {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("approval_unavailable", "This approval is no longer available."),
        409,
      );
    }
    if (claim.idempotent) {
      const inFlight = resolvedApprovals.get(approvalId);
      if (!inFlight) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("approval_in_progress", "This client is already handling the approval."),
          409,
        );
      }
      await inFlight.promise;
      const repeated = approvalClaims.resolveApproval(approvalId, clientId, decisionValue);
      if (repeated.kind === "conflict") {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("approval_decision_conflict", "This approval was resolved differently."),
          409,
        );
      }
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        ResolveApprovalResponseSchema.parse({ ok: true }),
      );
    }

    pendingApprovals.delete(approvalId);
    const resolution = resolveAppServerRequest(
      pending,
      parsed.data.decision,
      parsed.data.answers ?? [],
    )
      .then(async () => {
        approvalClaims.resolveApproval(approvalId, clientId, decisionValue);
        if (pending.messageId) {
          markApprovalMessageResolved(
            messagesByThreadId,
            pending.threadId,
            pending.messageId,
            parsed.data.decision,
          );
        }
        if (runtimeEventProjector) {
          try {
            const thread = threads.get(pending.threadId);
            const message = pending.messageId
              ? messagesByThreadId
                  .get(pending.threadId)
                  ?.find((candidate) => candidate.id === pending.messageId)
              : undefined;
            const payload =
              pending.kind === "structuredUserInput"
                ? {
                    requestId: approvalId,
                    threadId: pending.threadId,
                    type: "thread.input_request.resolved" as const,
                  }
                : thread && message
                  ? {
                      message,
                      thread,
                      type: "thread.message.created" as const,
                    }
                  : undefined;
            if (payload) {
              await runtimeEventProjector.publish({
                eventId: `relay-approval-resolved:${relayRuntimeId}:${approvalId}`,
                originClientId: clientId,
                payload: JSON.parse(JSON.stringify(payload)) as JsonValue,
                runtimeId: relayRuntimeId,
                threadId: pending.threadId,
                turnId: pending.turnId,
                type: payload.type,
              });
            }
          } catch (error) {
            relayDebugLog("approval.resolution_event_failed", {
              approvalId,
              error: errorMessage(error),
            });
          }
        }
        trimResolvedApprovals(resolvedApprovals);
      })
      .catch((error: unknown) => {
        resolvedApprovals.delete(approvalId);
        pendingApprovals.set(approvalId, pending);
        approvalClaims.releaseApprovalClaim(approvalId, clientId);
        throw error;
      });
    resolvedApprovals.set(approvalId, { promise: resolution });
    await resolution;
    return secureJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      ResolveApprovalResponseSchema.parse({ ok: true }),
    );
  });

  app.post(apiPaths.threads, async (c) => {
    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      CreateThreadRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }

    const selectedWorkspacePath = await validateThreadWorkspacePath(
      workspacePath,
      parsed.data.workspacePath,
    );
    if (!selectedWorkspacePath.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("invalid_workspace_path", selectedWorkspacePath.error),
        400,
      );
    }

    if (parsed.data.provider && parsed.data.provider !== "codex") {
      const provider = agentProviders.get(parsed.data.provider);
      if (!provider) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("unsupported", `Provider ${parsed.data.provider} is not available.`),
          400,
        );
      }
      if (parsed.data.prompt) {
        // Never drop a prompt silently: provider turns are stream-only.
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError(
            "unsupported",
            "Create the provider thread without a prompt, then send it via POST /v1/threads/:threadId/runs/stream.",
          ),
          400,
        );
      }
      const now = new Date().toISOString();
      const pendingThreadId = prefixedThreadId(provider.name, `pending-${randomUUID()}`);
      const metadata = await resolveSyncedThread(
        ThreadSummarySchema.parse({
          id: pendingThreadId,
          provider: provider.name,
          title:
            parsed.data.title ??
            titleFromPrompt(parsed.data.prompt) ??
            `New ${provider.name} thread`,
          createdAt: now,
          updatedAt: now,
          state: "idle",
          cwd: selectedWorkspacePath.path,
          model: parsed.data.model,
          messageCount: 0,
        }),
        "relay",
      );
      threads.set(pendingThreadId, metadata);
      messagesByThreadId.set(pendingThreadId, []);
      const response: CreateThreadResponse = {
        thread: metadata,
        messages: [],
      };
      return secureJson(c, options.pairing, secureSessionsByTokenHash, response, 201);
    }

    const hasRequestRuntimeOptions = hasExplicitRunOptions(parsed.data);
    const runOptions =
      parsed.data.prompt || hasRequestRuntimeOptions
        ? withRuntimePreferences(await preferences.read(selectedWorkspacePath.path), parsed.data)
        : parsed.data;
    const { threadId } = appServer
      ? await createAppServerThreadRecord({
          appServer,
          messagesByThreadId,
          options: runOptions,
          persistRuntimeOptions: Boolean(runOptions.prompt) || hasRequestRuntimeOptions,
          threads,
          title: runOptions.title,
          workspacePath: selectedWorkspacePath.path,
        })
      : createThreadRecord({
          codex,
          liveThreads,
          messagesByThreadId,
          threads,
          title: runOptions.title,
          prompt: runOptions.prompt,
          runOptions,
          threadOptions: buildThreadOptions(
            { ...threadOptions, workingDirectory: selectedWorkspacePath.path },
            runOptions,
          ),
        });
    await resolveSyncedThread(
      threads.get(threadId)!,
      relaySyncRuntimeMode === "shared_live" ? "shared" : "relay",
    );
    if (appServer && !runOptions.prompt) {
      pendingRelayAppServerThreadIds.add(threadId);
    }

    const skills = runOptions.skills ?? [];
    const prompt = runOptions.prompt;

    if (!prompt) {
      const response: CreateThreadResponse = {
        thread: threads.get(threadId)!,
        messages: messagesByThreadId.get(threadId) ?? [],
      };
      return secureJson(c, options.pairing, secureSessionsByTokenHash, response, 201);
    }

    if (appServer && runtimeEventProjector && appServerEventMapper && threadCommandSequencer) {
      const run = await runProjectedAppServerPrompt({
        appServer,
        attachments: runOptions.attachments ?? [],
        clientUserMessageId: randomUUID(),
        commandSequencer: threadCommandSequencer,
        mapper: appServerEventMapper,
        originClientId: await authenticatedClientIdForRequest(c),
        projector: runtimeEventProjector,
        prompt,
        runOptions,
        skills,
        threadId,
        workspacePath: selectedWorkspacePath.path,
      });
      const completed = await run.completion;
      const response: CreateThreadResponse = {
        thread: completed.thread,
        messages: messagesByThreadId.get(threadId) ?? [],
      };
      return secureJson(c, options.pairing, secureSessionsByTokenHash, response, 201);
    }

    const response = await runPromptBuffered({
      codex,
      liveThreads,
      messagesByThreadId,
      prompt,
      attachments: runOptions.attachments ?? [],
      threadId,
      threadOptions: { ...threadOptions, workingDirectory: selectedWorkspacePath.path },
      runOptions,
      skills,
      threads,
    });

    return secureJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      response.body,
      response.status,
    );
  });

  app.post("/v1/threads/:threadId/runs", async (c) => {
    const threadId = c.req.param("threadId");
    if (parsePrefixedThreadId(threadId)) {
      // Buffered runs are a codex-SDK path; provider turns are stream-only so
      // approvals and deltas always have a live channel back to the client.
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(
          "unsupported",
          `Thread ${threadId} belongs to an external agent provider; use POST /v1/threads/${threadId}/runs/stream instead.`,
        ),
        400,
      );
    }
    const knownThread = await ensureKnownThread({
      appServer,
      threadId,
      messagesByThreadId,
      threads,
    });
    if (!knownThread) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("not_found", `Thread ${threadId} is not known to this server.`),
        404,
      );
    }

    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      RunThreadRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }

    if (threadCommandSequencer) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(
          "stream_required",
          `Durable Codex runs require POST /v1/threads/${threadId}/runs/stream.`,
        ),
        409,
      );
    }

    const runOptions = inheritExistingAppServerThreadSettings(
      withRuntimePreferences(await preferences.read(knownThread.cwd ?? workspacePath), parsed.data),
      Boolean(appServer) && !pendingRelayAppServerThreadIds.has(threadId),
    );
    const skills = runOptions.skills ?? [];
    const prompt = runOptions.prompt;
    const response = await runPromptBuffered({
      codex,
      liveThreads,
      messagesByThreadId,
      prompt,
      attachments: runOptions.attachments ?? [],
      threadId,
      threadOptions: { ...threadOptions, workingDirectory: knownThread.cwd ?? workspacePath },
      runOptions,
      skills,
      threads,
    });
    if (response.status === 200) {
      pendingRelayAppServerThreadIds.delete(threadId);
    }

    return secureJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      response.body,
      response.status,
    );
  });

  app.post("/v1/threads/:threadId/input", async (c) => {
    const threadId = c.req.param("threadId");
    const knownThread = await ensureKnownThread({
      appServer,
      threadId,
      messagesByThreadId,
      threads,
    });
    if (!knownThread) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("not_found", `Thread ${threadId} is not known to this server.`),
        404,
      );
    }
    if (!appServer) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("unsupported", "Running-thread input requires the Codex app-server."),
        409,
      );
    }
    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      RunThreadRequestSchema,
    );
    if (!parsed.success) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }

    const clientUserMessageId = parsed.data.clientUserMessageId ?? randomUUID();
    const existingAcceptance =
      await threadCommandSequencer?.getAcceptedCommand(clientUserMessageId);
    if (existingAcceptance && existingAcceptance.threadId !== threadId) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(
          "idempotency_conflict",
          `clientUserMessageId ${clientUserMessageId} is already bound to another thread.`,
        ),
        409,
      );
    }
    const runOptions = inheritExistingAppServerThreadSettings(
      withRuntimePreferences(await preferences.read(knownThread.cwd ?? workspacePath), parsed.data),
      true,
    );
    const skills = runOptions.skills ?? [];
    const prompt = runOptions.prompt;
    if (threadCommandSequencer && options.relayStateStore) {
      const originClientId = await authenticatedClientIdForRequest(c);
      const acceptance = await threadCommandSequencer.acceptCommand({
        activeBehavior: parsed.data.activeBehavior ?? "queue",
        clientUserMessageId,
        originClientId,
        payload: JSON.parse(
          JSON.stringify({
            ...runOptions,
            attachments: runOptions.attachments ?? [],
            prompt,
            skills,
            workspacePath: knownThread.cwd ?? workspacePath,
          }),
        ) as JsonValue,
        runtimeId: relayRuntimeId,
        threadId,
      });
      const acceptedTurn = persistedTurnFromAcceptance(acceptance);
      if (acceptedTurn && runtimeEventProjector && appServerEventMapper) {
        for (const draft of appServerEventMapper.projectTurnSnapshot(threadId, acceptedTurn)) {
          await runtimeEventProjector.publish(draft);
        }
      }
      const thread =
        acceptance.acceptedAs === "read_only"
          ? knownThread
          : updateThread(threads, messagesByThreadId, threadId, {
              state: "running",
              lastPrompt: promptWithAttachmentReferences(prompt, runOptions.attachments ?? []),
              lastError: acceptance.error,
              ...runtimeMetadataFromOptions(runOptions),
            });
      const persistentQueue = await listPersistentThreadQueue(threadId);
      const response: SubmitThreadInputResponse = SubmitThreadInputResponseSchema.parse({
        acceptedAs: acceptance.acceptedAs,
        input: persistedQueuedInputSummary(acceptance),
        queueLength: persistentQueue.length,
        thread,
      });
      return secureJson(c, options.pairing, secureSessionsByTokenHash, response, 202);
    }
    if (knownThread.state !== "running") {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("thread_not_running", `Thread ${threadId} is not currently running.`),
        409,
      );
    }
    const queuedInputs = queuedInputsByThreadId.get(threadId) ?? [];
    const queuedInput: QueuedThreadInput = {
      attachments: runOptions.attachments ?? [],
      id: randomUUID(),
      prompt,
      runOptions,
      skills,
      workspacePath: knownThread.cwd ?? workspacePath,
    };
    queuedInputs.push(queuedInput);
    queuedInputsByThreadId.set(threadId, queuedInputs);

    const thread = updateThread(threads, messagesByThreadId, threadId, {
      state: "running",
      lastPrompt: promptWithAttachmentReferences(prompt, runOptions.attachments ?? []),
      lastError: undefined,
      ...runtimeMetadataFromOptions(runOptions),
    });
    const response: SubmitThreadInputResponse = SubmitThreadInputResponseSchema.parse({
      acceptedAs: "queued",
      input: queuedThreadInputSummary(queuedInput),
      queueLength: queuedInputsByThreadId.get(threadId)?.length ?? 0,
      thread,
    });
    return secureJson(c, options.pairing, secureSessionsByTokenHash, response, 202);
  });

  app.delete("/v1/threads/:threadId/input/:inputId", async (c) => {
    const threadId = c.req.param("threadId");
    const inputId = c.req.param("inputId");
    if (threadCommandSequencer) {
      const existing = await options.relayStateStore?.getQueuedInput(inputId);
      if (!existing || existing.threadId !== threadId) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("not_found", `Queued input ${inputId} is not known to this thread.`),
          404,
        );
      }
      const cancelled = await threadCommandSequencer.cancelQueuedInput(inputId);
      if (!cancelled) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("not_found", `Queued input ${inputId} is not known to this thread.`),
          404,
        );
      }
      const thread = threads.get(threadId);
      if (!thread) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("not_found", `Thread ${threadId} is not known to this server.`),
          404,
        );
      }
      const response = QueuedThreadInputActionResponseSchema.parse({
        input: persistedQueuedInputSummary(cancelled),
        queueLength: (await listPersistentThreadQueue(threadId)).length,
        thread,
      });
      return secureJson(c, options.pairing, secureSessionsByTokenHash, response, 200);
    }
    const queuedInput = removeQueuedInput(queuedInputsByThreadId, threadId, inputId);
    if (!queuedInput) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("not_found", `Queued input ${inputId} is not known to this thread.`),
        404,
      );
    }
    const thread = threads.get(threadId);
    if (!thread) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("not_found", `Thread ${threadId} is not known to this server.`),
        404,
      );
    }
    const response = QueuedThreadInputActionResponseSchema.parse({
      input: queuedThreadInputSummary(queuedInput),
      queueLength: queuedInputsByThreadId.get(threadId)?.length ?? 0,
      thread,
    });
    return secureJson(c, options.pairing, secureSessionsByTokenHash, response, 200);
  });

  app.post("/v1/threads/:threadId/input/:inputId/steer", async (c) => {
    const threadId = c.req.param("threadId");
    const inputId = c.req.param("inputId");
    const knownThread = await ensureKnownThread({
      appServer,
      threadId,
      messagesByThreadId,
      threads,
    });
    if (!knownThread) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("not_found", `Thread ${threadId} is not known to this server.`),
        404,
      );
    }
    if (!appServer) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("unsupported", "Running-thread input requires the Codex app-server."),
        409,
      );
    }
    if (threadCommandSequencer) {
      const existing = await options.relayStateStore?.getQueuedInput(inputId);
      if (!existing || existing.threadId !== threadId) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("not_found", `Queued input ${inputId} is not known to this thread.`),
          404,
        );
      }
      const acceptance = await threadCommandSequencer.steerQueuedInput(inputId);
      if (!acceptance) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("not_found", `Queued input ${inputId} is not known to this thread.`),
          404,
        );
      }
      const acceptedTurn = persistedTurnFromAcceptance(acceptance);
      if (acceptedTurn && runtimeEventProjector && appServerEventMapper) {
        for (const draft of appServerEventMapper.projectTurnSnapshot(threadId, acceptedTurn)) {
          await runtimeEventProjector.publish(draft);
        }
      }
      const thread = updateThread(threads, messagesByThreadId, threadId, {
        state: acceptance.acceptedAs === "read_only" ? knownThread.state : "running",
        lastError: acceptance.error,
      });
      const response = QueuedThreadInputActionResponseSchema.parse({
        input: persistedQueuedInputSummary(acceptance),
        queueLength: (await listPersistentThreadQueue(threadId)).length,
        thread,
      });
      return secureJson(c, options.pairing, secureSessionsByTokenHash, response, 202);
    }
    if (knownThread.state !== "running") {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("thread_not_running", `Thread ${threadId} is not currently running.`),
        409,
      );
    }
    const queuedInput = queuedInputsByThreadId
      .get(threadId)
      ?.find((candidate) => candidate.id === inputId);
    if (!queuedInput) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("not_found", `Queued input ${inputId} is not known to this thread.`),
        404,
      );
    }

    let turnId = activeAppServerTurnIdsByThreadId.get(threadId);
    if (!turnId && typeof appServer.readThread === "function") {
      try {
        turnId = latestRunningTurnId(
          await appServer.readThread(threadId, {
            includeTurns: true,
          }),
        );
      } catch {}
    }
    if (!turnId) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("no_active_turn", `Thread ${threadId} does not have an active turn to steer.`),
        409,
      );
    }

    try {
      await appServer.steerTurn({
        clientUserMessageId: queuedInput.id,
        expectedTurnId: turnId,
        input: appServerTurnInput(queuedInput.prompt, queuedInput.attachments, queuedInput.skills),
        threadId,
      });
    } catch (error) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(
          "steer_unavailable",
          `Codex could not steer the active turn; the input remains queued. ${errorMessage(error)}`,
        ),
        409,
      );
    }
    removeQueuedInput(queuedInputsByThreadId, threadId, inputId);
    steeringThreads.add(threadId);
    const thread = updateThread(threads, messagesByThreadId, threadId, {
      state: "running",
      lastPrompt: promptWithAttachmentReferences(queuedInput.prompt, queuedInput.attachments),
      lastError: undefined,
    });
    const response = QueuedThreadInputActionResponseSchema.parse({
      input: queuedThreadInputSummary(queuedInput),
      queueLength: queuedInputsByThreadId.get(threadId)?.length ?? 0,
      thread,
    });
    return secureJson(c, options.pairing, secureSessionsByTokenHash, response, 202);
  });

  app.post("/v1/threads/:threadId/runs/interrupt", async (c) => {
    const threadId = c.req.param("threadId");
    const providerParsedId = parsePrefixedThreadId(threadId);
    if (providerParsedId) {
      const provider = agentProviders.get(providerParsedId.provider);
      const interrupted = provider ? await provider.interrupt(providerParsedId.nativeId) : false;
      const record = threads.get(threadId);
      if (!record) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("not_found", `Thread ${threadId} is not known to this server.`),
          404,
        );
      }
      if (!interrupted) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("no_active_turn", `Thread ${threadId} does not have an active turn.`),
          409,
        );
      }
      const thread = updateThread(threads, messagesByThreadId, threadId, {
        state: "completed",
        lastError: undefined,
      });
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        InterruptThreadRunResponseSchema.parse({ thread }),
        200,
      );
    }
    const knownThread = await ensureKnownThread({
      appServer,
      threadId,
      messagesByThreadId,
      threads,
    });
    relayDebugLog("thread.interrupt.requested", {
      knownState: knownThread?.state,
      path: c.req.path,
      threadId,
    });
    if (!knownThread) {
      relayDebugLog("thread.interrupt.rejected", {
        reason: "unknown_thread",
        threadId,
      });
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("not_found", `Thread ${threadId} is not known to this server.`),
        404,
      );
    }
    if (!appServer) {
      relayDebugLog("thread.interrupt.rejected", {
        reason: "app_server_unavailable",
        threadId,
      });
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("unsupported", "Running-thread interrupt requires the Codex app-server."),
        409,
      );
    }

    let turnId = activeAppServerTurnIdsByThreadId.get(threadId);
    if (!turnId && typeof appServer.readThread === "function") {
      try {
        turnId = latestRunningTurnId(await appServer.readThread(threadId));
      } catch {}
    }
    if (!turnId) {
      relayDebugLog("thread.interrupt.rejected", {
        reason: "no_active_turn",
        threadId,
      });
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("no_active_turn", `Thread ${threadId} does not have an active turn.`),
        409,
      );
    }

    try {
      await appServer.interruptTurn({ threadId, turnId });
    } catch (error) {
      relayDebugLog("thread.interrupt.failed", {
        error: errorMessage(error),
        threadId,
        turnId,
      });
      throw error;
    }
    relayDebugLog("thread.interrupt.completed", { threadId, turnId });
    activeAppServerTurnIdsByThreadId.delete(threadId);
    queuedInputsByThreadId.delete(threadId);
    steeringThreads.delete(threadId);
    const thread = updateThread(threads, messagesByThreadId, threadId, {
      state: "completed",
      lastError: undefined,
    });
    return secureJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      InterruptThreadRunResponseSchema.parse({ thread }),
      200,
    );
  });

  app.post("/v1/threads/:threadId/runs/stream", async (c) => {
    const threadId = c.req.param("threadId");
    const providerParsedId = parsePrefixedThreadId(threadId);
    if (providerParsedId) {
      const provider = agentProviders.get(providerParsedId.provider);
      if (!provider) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("unsupported", `Provider ${providerParsedId.provider} is not available.`),
          400,
        );
      }
      const providerThread =
        threads.get(threadId) ?? (await readExternalProviderThread(threadId))?.thread;
      if (!providerThread) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("not_found", `Thread ${threadId} is not known to this server.`),
          404,
        );
      }
      const parsedRequest = await parseRequestJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        StreamThreadRunRequestSchema,
      );
      if (!parsedRequest.success) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          validationError(parsedRequest.error),
          400,
        );
      }
      if (parsedRequest.data.syncProtocol === 1) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError(
            "sync_protocol_unsupported",
            "Stream snapshot protocol v1 is only available for passive Codex app-server streams.",
          ),
          400,
        );
      }
      const prompt = parsedRequest.data.prompt;
      const nativeThreadId = providerParsedId.nativeId.startsWith("pending-")
        ? ""
        : providerParsedId.nativeId;
      const encoder = new TextEncoder();
      const secureSession = getSecureSessionForRequest(
        c,
        options.pairing,
        secureSessionsByTokenHash,
      );
      if (!prompt && nativeThreadId && provider.watchThread) {
        let disposeWatch: (() => void) | undefined;
        let keepAlive: ReturnType<typeof setInterval> | undefined;
        let stopped = false;
        let watchController: ReadableStreamDefaultController<Uint8Array> | undefined;
        const stopWatch = () => {
          if (stopped) {
            return;
          }
          stopped = true;
          disposeWatch?.();
          if (keepAlive) {
            clearInterval(keepAlive);
          }
        };
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            watchController = controller;
            activeStreamControllers.add(controller);
            sendSse(controller, encoder, secureSession, {
              type: "thread.state.changed",
              thread: providerThread,
            });
            try {
              disposeWatch = await provider.watchThread!({
                nativeThreadId,
                emit(entry) {
                  if (stopped) {
                    return;
                  }
                  const currentMessages = messagesByThreadId.get(threadId) ?? [];
                  const previous = currentMessages.at(-1);
                  if (
                    entry.role === "user" &&
                    previous?.role === entry.role &&
                    previous.content === entry.content
                  ) {
                    return;
                  }
                  const message = appendMessage(messagesByThreadId, threadId, {
                    role: entry.role,
                    content: entry.content,
                    createdAt: entry.createdAt,
                    details: entry.details,
                    kind: entry.kind,
                    state: entry.state ?? "completed",
                  });
                  const thread = updateThread(threads, messagesByThreadId, threadId, {
                    state: providerThread.state,
                    lastError: undefined,
                  });
                  sendSse(controller, encoder, secureSession, {
                    type: "thread.message.created",
                    thread,
                    message,
                  });
                },
              });
              if (!disposeWatch) {
                throw new Error(`Provider ${provider.name} cannot watch thread ${threadId}.`);
              }
              if (stopped) {
                disposeWatch();
                return;
              }
              keepAlive = setInterval(() => {
                if (!stopped) {
                  controller.enqueue(encoder.encode(": keep-alive\n\n"));
                }
              }, 15_000);
            } catch (error) {
              const thread = updateThread(threads, messagesByThreadId, threadId, {
                lastError: errorMessage(error),
              });
              sendSse(controller, encoder, secureSession, {
                type: "thread.error",
                thread,
                error: apiError("provider_watch_failed", errorMessage(error)).error,
              });
              stopWatch();
              activeStreamControllers.delete(controller);
              closeSseController(controller);
            }
          },
          cancel() {
            stopWatch();
            if (watchController) {
              activeStreamControllers.delete(watchController);
            }
          },
        });
        return new Response(stream, {
          headers: {
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
            "content-type": "text/event-stream; charset=utf-8",
          },
        });
      }
      if (!prompt) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("unsupported", `Provider ${provider.name} does not support live mirroring.`),
          409,
        );
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          activeStreamControllers.add(controller);
          void runExternalProviderPromptStreamed({
            controller,
            encoder,
            prompt,
            provider,
            nativeThreadId,
            secureSession,
            skills: parsedRequest.data.skills ?? [],
            threadId,
            model: parsedRequest.data.model ?? providerThread.model,
            workspacePath: providerThread.cwd ?? workspacePath,
          }).finally(() => {
            activeStreamControllers.delete(controller);
          });
        },
      });
      return new Response(stream, {
        headers: {
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "content-type": "text/event-stream; charset=utf-8",
        },
      });
    }
    if (appServerThreadSubscriptions) {
      try {
        await appServerThreadSubscriptions.prewarm(threadId);
      } catch (error) {
        relayDebugLog("thread.stream.subscription_failed", {
          error: errorMessage(error),
          phase: "prewarm",
          threadId,
        });
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError(
            "desktop_sync_subscription_failed",
            `Unable to subscribe Agent Relay to this Codex Desktop task: ${errorMessage(error)}`,
          ),
          502,
        );
      }
    }
    let knownThread = await ensureKnownThread({
      appServer,
      threadId,
      messagesByThreadId,
      threads,
    });
    if (knownThread) {
      knownThread = await resolveSyncedThread(
        knownThread,
        knownThread.runtimeOwner ?? (relaySyncRuntimeMode === "shared_live" ? "shared" : "desktop"),
      );
    }
    relayDebugLog("thread.stream.requested", {
      knownState: knownThread?.state,
      path: c.req.path,
      threadId,
    });
    if (!knownThread) {
      relayDebugLog("thread.stream.rejected", {
        reason: "unknown_thread",
        threadId,
      });
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("not_found", `Thread ${threadId} is not known to this server.`),
        404,
      );
    }

    const parsed = await parseRequestJson(
      c,
      options.pairing,
      secureSessionsByTokenHash,
      StreamThreadRunRequestSchema,
    );
    if (!parsed.success) {
      relayDebugLog("thread.stream.rejected", {
        reason: "invalid_request",
        threadId,
      });
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        validationError(parsed.error),
        400,
      );
    }
    const usesStreamSnapshotV1 = parsed.data.syncProtocol === 1;
    if (usesStreamSnapshotV1 && parsed.data.prompt) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(
          "sync_protocol_unsupported",
          "Stream snapshot protocol v1 only supports passive thread attachment.",
        ),
        400,
      );
    }
    if (usesStreamSnapshotV1 && parsed.data.afterSeq !== undefined) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(
          "sync_protocol_invalid_cursor",
          "Stream snapshot protocol v1 starts from a fresh barrier and cannot include afterSeq.",
        ),
        400,
      );
    }
    if (usesStreamSnapshotV1 && (!runtimeEventProjector || !appServerEventMapper || !appServer)) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(
          "sync_protocol_unavailable",
          "Stream snapshot protocol v1 requires the persistent Codex app-server projector.",
        ),
        409,
      );
    }
    const clientUserMessageId = parsed.data.prompt
      ? (parsed.data.clientUserMessageId ?? randomUUID())
      : undefined;
    const existingAcceptance = clientUserMessageId
      ? await threadCommandSequencer?.getAcceptedCommand(clientUserMessageId)
      : undefined;
    if (existingAcceptance && existingAcceptance.threadId !== threadId) {
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError(
          "idempotency_conflict",
          `clientUserMessageId ${clientUserMessageId} is already bound to another thread.`,
        ),
        409,
      );
    }
    if (parsed.data.prompt) {
      const access = await threadWriteAccess(threadId);
      if (!access.writable) {
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError("desktop_thread_read_only", access.reason),
          409,
        );
      }
    }
    if (!parsed.data.prompt && !appServer) {
      relayDebugLog("thread.stream.rejected", {
        reason: "attach_requires_app_server",
        threadId,
      });
      return secureJson(
        c,
        options.pairing,
        secureSessionsByTokenHash,
        apiError("unsupported", "Running-thread stream attachment requires the Codex app-server."),
        409,
      );
    }

    const runOptions = inheritExistingAppServerThreadSettings(
      withRuntimePreferences(await preferences.read(knownThread.cwd ?? workspacePath), parsed.data),
      Boolean(appServer) && !pendingRelayAppServerThreadIds.has(threadId),
    );
    relayDebugLog("thread.stream.accepted", {
      hasPrompt: Boolean(runOptions.prompt),
      source: knownThread.source,
      threadId,
      workspacePath: knownThread.cwd ?? workspacePath,
    });
    const encoder = new TextEncoder();
    const secureSession = getSecureSessionForRequest(c, options.pairing, secureSessionsByTokenHash);
    const originClientId = await pairedClientSessionIdForAuthorization(
      c.req.header("authorization"),
      options.pairing,
    );
    const authenticatedClientId = options.pairing
      ? await authenticatedClientIdForRequest(c)
      : undefined;
    // Direct fetch on iOS cannot reliably cancel an SSE request. A paired
    // client only displays one task, so its next passive attachment owns the
    // single subscription even when it switches to a different task.
    const passiveStreamKey = authenticatedClientId;
    let releaseAppServerSubscription = (): void => undefined;
    if (appServerThreadSubscriptions) {
      try {
        const subscription = await appServerThreadSubscriptions.acquire(threadId);
        releaseAppServerSubscription = subscription.release;
      } catch (error) {
        relayDebugLog("thread.stream.subscription_failed", {
          error: errorMessage(error),
          threadId,
        });
        return secureJson(
          c,
          options.pairing,
          secureSessionsByTokenHash,
          apiError(
            "desktop_sync_subscription_failed",
            `Unable to subscribe Agent Relay to this Codex Desktop task: ${errorMessage(error)}`,
          ),
          502,
        );
      }
    }
    if (runOptions.prompt && passiveStreamKey) {
      passiveThreadStreamsByClient.get(passiveStreamKey)?.close("superseded-by-prompt");
    }
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let closeProjectedClient = (): void => undefined;
    const streamToken = {};
    let clientClosed = false;
    let streamSettled = false;
    let stopHeartbeat: (() => void) | undefined;
    let stopPreviewMonitor = (): void => undefined;
    const closeClientStream = (reason?: unknown) => {
      if (clientClosed) {
        return;
      }
      clientClosed = true;
      streamSettled = true;
      if (stopHeartbeat) {
        stopHeartbeat();
        stopHeartbeat = undefined;
      }
      if (
        passiveStreamKey &&
        passiveThreadStreamsByClient.get(passiveStreamKey)?.token === streamToken
      ) {
        passiveThreadStreamsByClient.delete(passiveStreamKey);
      }
      closeProjectedClient();
      releaseAppServerSubscription();
      if (streamController) {
        activeStreamControllers.delete(streamController);
        closeSseController(streamController);
      }
      stopPreviewMonitor();
      stopPreviewMonitor = () => undefined;
      relayDebugLog("thread.stream.client_closed", {
        reason: debugReason(reason),
        threadId,
      });
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        activeStreamControllers.add(controller);
        relayDebugLog("thread.stream.started", {
          mode: !runOptions.prompt && appServer ? "attach" : "run",
          threadId,
        });
        stopHeartbeat = startSseHeartbeat(controller, encoder, () => {
          if (!clientClosed) {
            closeClientStream("heartbeat-enqueue-failed");
          }
        });
        const startPreviewMonitor = () => {
          stopPreviewMonitor = startWebPreviewTargetMonitor({
            bridgeUrl: c.req.url,
            send(target) {
              if (runtimeEventProjector && appServerEventMapper) {
                void runtimeEventProjector.publish({
                  eventId: `relay-preview:${relayRuntimeId}:${threadId}:${randomUUID()}`,
                  originClientId,
                  payload: JSON.parse(
                    JSON.stringify({ type: "thread.preview_target.detected", threadId, target }),
                  ),
                  runtimeId: relayRuntimeId,
                  threadId,
                  type: "thread.preview_target.detected",
                });
                return;
              }
              sendSse(controller, encoder, secureSession, {
                type: "thread.preview_target.detected",
                threadId,
                target,
              });
            },
          });
        };
        if (!usesStreamSnapshotV1) {
          startPreviewMonitor();
        }
        if (!runOptions.prompt && passiveStreamKey) {
          const previous = passiveThreadStreamsByClient.get(passiveStreamKey);
          passiveThreadStreamsByClient.set(passiveStreamKey, {
            close: closeClientStream,
            token: streamToken,
          });
          previous?.close("superseded");
        }
        if (runtimeEventProjector && appServerEventMapper && appServer) {
          const stagedSyncEvents: Array<{
            event: StreamThreadRunEvent;
            persisted: {
              eventId: string;
              originClientId?: string;
              runtimeId: string;
              seq: number;
            };
          }> = [];
          let stagedSyncBytes = 0;
          let stagedSyncOverflow:
            | {
                bytes: number;
                events: number;
              }
            | undefined;
          let syncBarrierFlushed = !usesStreamSnapshotV1;
          const emitProjectedEvent = (
            event: StreamThreadRunEvent,
            persisted: {
              eventId: string;
              originClientId?: string;
              runtimeId: string;
              seq: number;
            },
          ) => {
            sendSse(
              controller,
              encoder,
              secureSession,
              StreamThreadRunEventSchema.parse({
                ...event,
                eventId: persisted.eventId,
                originClientId: persisted.originClientId,
                runtimeId: persisted.runtimeId,
                seq: persisted.seq,
              }),
            );
          };
          const sendProjectedEvent = (
            event: StreamThreadRunEvent,
            persisted: {
              eventId: string;
              originClientId?: string;
              runtimeId: string;
              seq: number;
            },
          ) => {
            if (!syncBarrierFlushed) {
              if (stagedSyncOverflow) {
                return;
              }
              const stagedBytes = encoder.encode(
                JSON.stringify({
                  ...event,
                  eventId: persisted.eventId,
                  originClientId: persisted.originClientId,
                  runtimeId: persisted.runtimeId,
                  seq: persisted.seq,
                }),
              ).byteLength;
              const nextEventCount = stagedSyncEvents.length + 1;
              const nextByteCount = stagedSyncBytes + stagedBytes;
              if (
                nextEventCount > streamSnapshotStageMaxEvents ||
                nextByteCount > streamSnapshotStageMaxBytes
              ) {
                stagedSyncOverflow = { bytes: nextByteCount, events: nextEventCount };
                stagedSyncEvents.length = 0;
                stagedSyncBytes = 0;
                return;
              }
              stagedSyncEvents.push({ event, persisted });
              stagedSyncBytes = nextByteCount;
              return;
            }
            emitProjectedEvent(event, persisted);
          };
          if (!runOptions.prompt) {
            void attachProjectedThreadStream({
              afterSeq: usesStreamSnapshotV1 ? undefined : parsed.data.afterSeq,
              mapEvent: mapUnavailableApprovalEvent,
              onError(error) {
                relayDebugLog("thread.stream.projected_attach_failed", {
                  error: errorMessage(error),
                  threadId,
                });
              },
              projector: runtimeEventProjector,
              runtimeId: relayRuntimeId,
              send: sendProjectedEvent,
              threadId,
            })
              .then(async (attachment) => {
                closeProjectedClient = attachment.close;
                if (clientClosed) {
                  attachment.close();
                  return;
                }
                if (usesStreamSnapshotV1) {
                  if (stagedSyncOverflow) {
                    syncBarrierFlushed = true;
                    relayDebugLog("thread.stream.sync_stage_overflow", {
                      bytes: stagedSyncOverflow.bytes,
                      events: stagedSyncOverflow.events,
                      threadId,
                    });
                    sendSse(controller, encoder, secureSession, {
                      type: "thread.error",
                      thread: threads.get(threadId) ?? knownThread,
                      error: apiError(
                        "stream_snapshot_buffer_overflow",
                        "The live stream changed too quickly to take a safe snapshot. Reconnect to try again.",
                      ).error,
                    });
                    attachment.close();
                    await attachment.completion;
                    return;
                  }
                  sendSse(controller, encoder, secureSession, {
                    type: "thread.sync.attached",
                    barrierSeq: attachment.barrierSeq,
                    runtimeId: relayRuntimeId,
                    threadId,
                  });
                  for (const staged of stagedSyncEvents.sort(
                    (left, right) => left.persisted.seq - right.persisted.seq,
                  )) {
                    emitProjectedEvent(staged.event, staged.persisted);
                  }
                  stagedSyncEvents.length = 0;
                  stagedSyncBytes = 0;
                  syncBarrierFlushed = true;
                  startPreviewMonitor();
                }
                if (
                  !usesStreamSnapshotV1 &&
                  knownThread.state !== "running" &&
                  knownThread.liveSyncStatus !== "live"
                ) {
                  await runtimeEventProjector.publish({
                    eventId: `relay-attach-state:${relayRuntimeId}:${threadId}:${randomUUID()}`,
                    payload: JSON.parse(
                      JSON.stringify({ type: "thread.state.changed", thread: knownThread }),
                    ),
                    runtimeId: relayRuntimeId,
                    threadId,
                    type: "thread.state.changed",
                  });
                  attachment.close();
                }
                await attachment.completion;
              })
              .catch((error: unknown) => {
                sendSse(controller, encoder, secureSession, {
                  type: "thread.error",
                  thread: knownThread,
                  error: apiError(
                    isRuntimeEventReplayGapError(error) ? error.code : "event_replay_failed",
                    errorMessage(error),
                  ).error,
                });
              })
              .finally(() => {
                relayDebugLog("thread.stream.finished", { mode: "projected-attach", threadId });
                closeClientStream("projected-attach-finished");
              });
            return;
          }

          void runProjectedAppServerPrompt({
            afterSeq: parsed.data.afterSeq,
            appServer,
            activeBehavior: parsed.data.activeBehavior,
            attachments: runOptions.attachments ?? [],
            clientUserMessageId: clientUserMessageId!,
            commandSequencer: threadCommandSequencer,
            mapClientEvent: mapUnavailableApprovalEvent,
            mapper: appServerEventMapper,
            onClientError(error) {
              relayDebugLog("thread.stream.projected_client_failed", {
                error: errorMessage(error),
                threadId,
              });
              if (isRuntimeEventReplayGapError(error)) {
                sendSse(controller, encoder, secureSession, {
                  type: "thread.error",
                  thread: knownThread,
                  error: apiError(error.code, error.message).error,
                });
              }
            },
            originClientId,
            projector: runtimeEventProjector,
            prompt: runOptions.prompt,
            runOptions,
            send: sendProjectedEvent,
            skills: runOptions.skills ?? [],
            threadId,
            workspacePath: knownThread.cwd ?? workspacePath,
          })
            .then(async (run) => {
              pendingRelayAppServerThreadIds.delete(threadId);
              closeProjectedClient = run.detachClient;
              if (clientClosed) {
                run.detachClient();
                return;
              }
              await run.completion;
            })
            .catch((error: unknown) => {
              relayDebugLog("thread.stream.projected_run_failed", {
                error: errorMessage(error),
                threadId,
              });
            })
            .finally(() => {
              relayDebugLog("thread.stream.finished", { mode: "projected-run", threadId });
              closeClientStream("projected-run-finished");
            });
          return;
        }
        if (!runOptions.prompt && appServer) {
          void streamRunningAppServerThread({
            appServer,
            controller,
            encoder,
            messagesByThreadId,
            pendingApprovals,
            secureSession,
            threadId,
            threads,
          }).finally(() => {
            relayDebugLog("thread.stream.finished", { mode: "attach", threadId });
            closeClientStream("attach-finished");
          });
          return;
        }
        const rawPrompt = runOptions.prompt;
        if (!rawPrompt) {
          sendSse(controller, encoder, secureSession, {
            type: "thread.error",
            thread: knownThread,
            error: apiError(
              "unsupported",
              "Running-thread stream attachment requires the Codex app-server.",
            ).error,
          });
          relayDebugLog("thread.stream.finished", { mode: "unsupported", threadId });
          closeClientStream("unsupported");
          return;
        }
        const skills = runOptions.skills ?? [];
        const prompt = rawPrompt;
        void runPromptStreamed({
          appServer,
          activeAppServerTurnIdsByThreadId,
          controller,
          codex,
          encoder,
          liveThreads,
          messagesByThreadId,
          pendingApprovals,
          queuedInputsByThreadId,
          prompt,
          attachments: runOptions.attachments ?? [],
          secureSession,
          skills,
          steeringThreads,
          threadId,
          threadOptions: { ...threadOptions, workingDirectory: knownThread.cwd ?? workspacePath },
          runOptions,
          threads,
        })
          .then(() => {
            pendingRelayAppServerThreadIds.delete(threadId);
          })
          .finally(() => {
            relayDebugLog("thread.stream.finished", { mode: "run", threadId });
            closeClientStream("run-finished");
          });
      },
      cancel(reason) {
        closeClientStream(reason);
        relayDebugLog("thread.stream.cancelled_by_client", {
          reason: debugReason(reason),
          settled: streamSettled,
          threadId,
        });
      },
    });

    return new Response(stream, {
      headers: {
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "content-type": "text/event-stream; charset=utf-8",
        "x-accel-buffering": "no",
      },
    });
  });

  return app;
}
