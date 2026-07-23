import { useSelector } from "@legendapp/state/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  AgentSkill,
  ListThreadsResponse,
  PromptAttachment as ApiPromptAttachment,
  PromptSkill as ApiPromptSkill,
  PendingInputRequest,
  ReasoningEffort,
  RuntimeMode,
  RuntimePreferences,
  ThreadCollaborationMode,
  ThreadDetailResponse,
  StreamThreadRunEvent,
  ThreadSummary,
  VersionResponse,
  WebPreviewTarget,
  WorkspaceChangesResponse,
  WorkspacePreviewNavigationRequest,
} from "codex-relay/api-schema";
import {
  WORKSPACE_PREVIEW_OPEN_PROTOCOL,
  WorkspacePreviewNavigationRequestSchema,
  promptMarkdownWithSkills,
  promptSkillDisplayName,
  promptSkillMentionTextCandidates,
} from "codex-relay/api-schema";
import {
  CameraView,
  useCameraPermissions,
  type BarcodeScanningResult,
  type ScanningResult,
} from "expo-camera";
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import { useFocusEffect, useNavigation } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  AppState,
  Keyboard,
  Linking,
  Modal,
  Pressable,
  type LayoutChangeEvent,
  useWindowDimensions,
  View,
} from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { KeyboardController } from "react-native-keyboard-controller";
import PagerView from "react-native-pager-view";
import Animated, { LinearTransition } from "react-native-reanimated";
import { SafeAreaView } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";

import { ThemedText } from "@/components/themed-text";
import { AppToast } from "@/components/ui/toast";
import { Colors, Fonts, Spacing } from "@/constants/theme";
import { activeThreadAfterRefresh } from "@/lib/active-thread-selection";
import { getActiveTurnBehavior } from "@/lib/active-turn-behavior";
import { pairingRecoveryToastMessage } from "@/lib/connection-error-toast";
import {
  clearThreadPresence,
  getCodexRelayServerUrl,
  getClientSessionId,
  getThread,
  hasCodexRelaySession,
  heartbeatThreadPresence,
  interruptThreadRun,
  isPairingQrPayloadError,
  listSkills,
  pairWithQrPayload,
  refreshSession,
  resolveApproval,
  resolveCodexRelayUrl,
  streamThreadRun,
  uploadFileAttachments,
  uploadImageAttachments,
  type ThreadStreamEventMetadata,
  type ThreadDetailWithStreamCursor,
} from "@/lib/codex-relay-api";
import { createClientUserMessageId } from "@/lib/client-user-message-id";
import {
  hapticLightImpact,
  hapticMediumImpact,
  hapticSelection,
  hapticSuccess,
  hapticWarning,
} from "@/lib/haptics";
import {
  runtimePreferencesForThread,
  runtimePreferencesForWorkspace,
} from "@/lib/runtime-preferences";
import {
  type ThreadSnapshotErrors,
  updateThreadSnapshotError,
} from "@/lib/thread-snapshot-recovery";
import {
  applyStreamEventToServerState,
  checkoutWorkspaceBranchServerState,
  clearThreadGoalServerState,
  clearServerState,
  commitPushWorkspaceServerState,
  createThreadServerState,
  fetchContextWindowState,
  fetchModelsState,
  fetchQueuedInputsState,
  fetchRateLimitsState,
  fetchStatusState,
  fetchThreadGoalState,
  fetchThreadState,
  fetchThreadsState,
  fetchWorkspaceChangesState,
  optimisticallySteerQueuedInputState,
  removePendingInputRequestState,
  removeQueuedThreadInputServerState,
  restoreOptimisticSteerQueuedInputState,
  serverStateKeys,
  serverStateQueryFns,
  setQueuedInputsState,
  setRuntimePreferencesResponseState,
  setStatusState,
  setThreadDetailState,
  setThreadRunningState,
  setThreadsState,
  steerQueuedThreadInputServerState,
  submitThreadInputServerState,
  updateThreadGoalServerState,
  updateRuntimePreferencesServerState,
} from "@/lib/server-state";
import { recordSuccessfulAiConversationForReviewPrompt } from "@/lib/store-review-prompt";
import { threadLiveSyncPresentation } from "@/lib/thread-live-sync";
import {
  concurrentTurnMessage,
  createThreadPresenceHeartbeat,
  type ThreadPresence,
  type ThreadPresenceHeartbeatController,
} from "@/lib/thread-presence";
import {
  completeThreadRunSession,
  eventsAfterThreadSnapshot,
  handleThreadRunStreamEvent,
  mobileThreadStreamMode,
  nextThreadSyncSnapshotBufferSize,
  recoverThreadEventReplayGap,
  startPassiveThreadStreamReconnect,
  startThreadSyncBarrierWatchdog,
  startThreadSyncProtocolRetry,
  threadSyncEventBeforeAttachmentError,
  threadSyncRecoveryAfterFailure,
  type BufferedThreadRunStreamEvent,
} from "@/lib/thread-run-stream";
import { createThreadStreamCursorStore } from "@/lib/thread-stream-cursor";
import { readCachedWorkspaceRuntimePreferences } from "@/lib/workspace-runtime-preferences-cache";
import {
  webPreviewScreenshotAttachment,
  webPreviewScreenshotCapacity,
  webPreviewScreenshotName,
  type WebPreviewScreenshotCapture,
} from "@/lib/web-preview-screenshot";
import {
  appendComposerAttachments,
  chatStore$,
  clearComposerDraft,
  clearThreadStreamReconnectRequest,
  composerThreadKey,
  getCollaborationMode,
  getComposerAttachments,
  getComposerDraft,
  getComposerSkills,
  moveNewThreadCollaborationMode,
  requestThreadStreamReconnect,
  resetChatSessionState,
  setActiveThread,
  setComposerAttachments,
  setComposerDraft,
  setComposerSkills,
  setConnection,
  setHasPairedSession,
  setServerUrl,
  setThreadCollaborationMode,
  setThreadMessagesLoading,
  type LocalPromptAttachment,
  type QueuedComposerPrompt,
} from "@/state/chat-store";
import { addWorkspacePreviewTab } from "@/state/workspace-preview-store";

import { ChatControls } from "./ChatControls";
import { providerFromThreadId } from "@/lib/agent-provider";
import {
  modelForSelection,
  normalizeRuntimePreferencesForModels,
  reasoningEffortForModel as resolveReasoningEffortForModel,
} from "./model-picker-options";
import {
  createRuntimePreferencesCoordinator,
  type RuntimePreferencesStage,
} from "./runtime-preferences-coordinator";
import { ChatShell } from "./ChatShell";
import type { ChatShellAction } from "./ChatShellHeader";
import { ConnectionBanner } from "./ConnectionBanner";
import {
  EXPANDED_DRAWER_BREAKPOINT,
  THREE_PANE_LAYOUT_BREAKPOINT,
  useIpadSplitLayout,
} from "./ipad-split-layout";
import { WorkspacePreviewSurface } from "./WorkspacePreviewSurface";
import type { WorkspaceMarkdownPreviewTarget } from "./workspace-preview/markdown-target";

const MAX_IMAGE_ATTACHMENTS = 3;
const MAX_PROMPT_ATTACHMENTS = 6;
const MAX_ATTACHMENT_PAYLOAD_BYTES = 8 * 1024 * 1024;
const CHAT_INPUT_NATIVE_ID = "chat-composer-input";
const CONNECTION_HEALTH_CHECK_MS = 5000;
const CONNECTION_RETRY_MS = 2500;
const STREAM_STALL_RECONNECT_MS = 45_000;
const STREAM_WATCHDOG_INTERVAL_MS = 10_000;
const SCANNER_TO_APPROVAL_SHEET_DELAY_MS = 450;
const COPY_TOAST_VISIBLE_MS = 1800;
const PREVIEW_RESIZE_HANDLE_WIDTH = 14;
const DEFAULT_PREVIEW_PANE_WIDTH = 540;
const MIN_CHAT_PANE_WIDTH = 420;
const MIN_PREVIEW_PANE_WIDTH = 360;
const EMPTY_SKILLS: AgentSkill[] = [];
const EMPTY_THREADS: ThreadSummary[] = [];
let isHandlingPairingLink = false;
let lastHandledPairingUrl: string | undefined;

type ChatScreenProps = {
  initialPairingUrl?: string | null;
};

export function ChatScreen({ initialPairingUrl }: ChatScreenProps = {}) {
  const { width } = useWindowDimensions();
  const { isSidebarVisible, toggleSidebar } = useIpadSplitLayout();
  const [pasteApprovalCode, setPasteApprovalCode] = useState<string | undefined>(undefined);
  const [pasteApprovalServerUrl, setPasteApprovalServerUrl] = useState<string | undefined>(
    undefined,
  );
  const [isPastePairOpen, setPastePairOpen] = useState(false);
  const [isPastePairing, setPastePairing] = useState(false);
  const [isAttachingFiles, setAttachingFiles] = useState(false);
  const [isAttachingImages, setAttachingImages] = useState(false);
  const composerFocusRequestKey = 0;
  const [isScannerOpen, setScannerOpen] = useState(false);
  const [isLoadingChanges, setLoadingChanges] = useState(false);
  const [workspaceChanges, setWorkspaceChanges] = useState<WorkspaceChangesResponse | undefined>(
    undefined,
  );
  const [workspaceChangesError, setWorkspaceChangesError] = useState<string | undefined>(undefined);
  const [
    optimisticRuntimePreferencesByWorkspacePath,
    setOptimisticRuntimePreferencesByWorkspacePath,
  ] = useState<Record<string, RuntimePreferences>>({});
  const [optimisticRuntimePreferences, setOptimisticRuntimePreferences] = useState<
    RuntimePreferences | undefined
  >(undefined);
  const [providerModelByThreadId, setProviderModelByThreadId] = useState<Record<string, string>>(
    {},
  );
  const [markdownPreviewTarget, setMarkdownPreviewTarget] = useState<
    WorkspaceMarkdownPreviewTarget | undefined
  >(undefined);
  const [isHandlingScan, setHandlingScan] = useState(false);
  const [activePagerPage, setActivePagerPage] = useState(0);
  const [isWidePreviewVisible, setWidePreviewVisible] = useState(true);
  const [wideLayoutWidth, setWideLayoutWidth] = useState(0);
  const [previewPaneWidth, setPreviewPaneWidth] = useState(DEFAULT_PREVIEW_PANE_WIDTH);
  const [scannerMessage, setScannerMessage] = useState("Point the camera at the connection QR.");
  const copyToastIdRef = useRef(0);
  const connectionErrorToastIdRef = useRef(0);
  const runtimePreferencesCoordinator = useMemo(createRuntimePreferencesCoordinator, []);
  const threadStreamCursor = useMemo(createThreadStreamCursorStore, []);
  const [copyToast, setCopyToast] = useState<{ id: number } | undefined>(undefined);
  const [connectionErrorToast, setConnectionErrorToast] = useState<
    { id: number; message: string } | undefined
  >(undefined);
  const [threadSnapshotErrors, setThreadSnapshotErrors] = useState<ThreadSnapshotErrors>({});
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const usesExpandedSidebar = width >= EXPANDED_DRAWER_BREAKPOINT;
  const usesWideLayout = width >= THREE_PANE_LAYOUT_BREAKPOINT;
  const drawerNavigation = useNavigation<{
    openDrawer?: () => void;
  }>();
  const queryClient = useQueryClient();
  const fetchCurrentStatus = useCallback(async () => {
    await runtimePreferencesCoordinator.afterUpdates();
    return fetchStatusState(queryClient);
  }, [queryClient, runtimePreferencesCoordinator]);
  const checkoutWorkspaceBranchMutation = useMutation({
    mutationFn: (body: Parameters<typeof checkoutWorkspaceBranchServerState>[1]) =>
      checkoutWorkspaceBranchServerState(queryClient, body),
    onSuccess: (_response, body) => {
      void queryClient
        .invalidateQueries({
          queryKey: serverStateKeys.workspaceChanges(body.workspacePath),
        })
        .catch(() => undefined);
    },
  });
  const commitPushWorkspaceMutation = useMutation({
    mutationFn: (body: Parameters<typeof commitPushWorkspaceServerState>[1]) =>
      commitPushWorkspaceServerState(queryClient, body),
    onSuccess: (_response, body) => {
      void queryClient
        .invalidateQueries({
          queryKey: serverStateKeys.workspaceChanges(body.workspacePath),
        })
        .catch(() => undefined);
    },
  });
  const createThreadMutation = useMutation({
    mutationFn: (body: Parameters<typeof createThreadServerState>[1]) =>
      createThreadServerState(queryClient, body),
    onSuccess: () => {
      void queryClient
        .invalidateQueries({ queryKey: serverStateKeys.threads() })
        .catch(() => undefined);
    },
  });
  const removeQueuedThreadInputMutation = useMutation({
    mutationFn: (input: { inputId: string; threadId: string }) =>
      removeQueuedThreadInputServerState(queryClient, input.threadId, input.inputId),
    onSuccess: (_response, input) => {
      void queryClient
        .invalidateQueries({
          queryKey: serverStateKeys.queuedInputs(input.threadId),
        })
        .catch(() => undefined);
      void queryClient
        .invalidateQueries({ queryKey: serverStateKeys.thread(input.threadId) })
        .catch(() => undefined);
    },
  });
  const steerQueuedThreadInputMutation = useMutation({
    mutationFn: (input: { inputId: string; threadId: string }) =>
      steerQueuedThreadInputServerState(queryClient, input.threadId, input.inputId),
    onMutate: async (input) => {
      const queuedInput = queryClient
        .getQueryData<Awaited<ReturnType<typeof serverStateQueryFns.queuedInputs>>>(
          serverStateKeys.queuedInputs(input.threadId),
        )
        ?.inputs.find((candidate) => candidate.id === input.inputId);
      if (!queuedInput) {
        return undefined;
      }
      const snapshot = await optimisticallySteerQueuedInputState(
        queryClient,
        input.threadId,
        queuedInput,
      );
      return { snapshot };
    },
    onError: (_caught, input, context) => {
      restoreOptimisticSteerQueuedInputState(queryClient, input.threadId, context?.snapshot);
    },
    onSuccess: (_response, input) => {
      void queryClient
        .invalidateQueries({
          queryKey: serverStateKeys.queuedInputs(input.threadId),
        })
        .catch(() => undefined);
      void queryClient
        .invalidateQueries({ queryKey: serverStateKeys.thread(input.threadId) })
        .catch(() => undefined);
    },
  });
  const updateThreadGoalMutation = useMutation({
    mutationFn: (input: {
      objective?: string;
      status?: "active" | "paused";
      threadId: string;
      tokenBudget?: number | null;
    }) =>
      updateThreadGoalServerState(queryClient, input.threadId, {
        objective: input.objective,
        status: input.status,
        tokenBudget: input.tokenBudget,
      }),
    onSuccess: (_response, input) => {
      void queryClient
        .invalidateQueries({ queryKey: serverStateKeys.thread(input.threadId) })
        .catch(() => undefined);
    },
  });
  const clearThreadGoalMutation = useMutation({
    mutationFn: (input: { threadId: string }) =>
      clearThreadGoalServerState(queryClient, input.threadId),
    onSuccess: (_response, input) => {
      void queryClient
        .invalidateQueries({ queryKey: serverStateKeys.thread(input.threadId) })
        .catch(() => undefined);
    },
  });
  const submitThreadInputMutation = useMutation({
    mutationFn: (input: {
      body: Parameters<typeof submitThreadInputServerState>[2];
      threadId: string;
    }) => submitThreadInputServerState(queryClient, input.threadId, input.body),
    onSuccess: (_response, input) => {
      queryClient.setQueryData(serverStateKeys.thread(input.threadId), (current) => current);
      queryClient.setQueryData(serverStateKeys.threads(), (current) => current);
    },
  });
  const updateRuntimePreferencesMutation = useMutation({
    mutationFn(input: {
      body: Parameters<typeof updateRuntimePreferencesServerState>[0];
      stage: RuntimePreferencesStage;
    }) {
      return runtimePreferencesCoordinator.enqueue(async () => {
        await queryClient.cancelQueries({ queryKey: serverStateKeys.status() });
        return updateRuntimePreferencesServerState(input.body);
      });
    },
    onSuccess(response, input) {
      setRuntimePreferencesResponseState(queryClient, response);
      if (!runtimePreferencesCoordinator.settle(input.stage)) {
        return;
      }
      const targetWorkspacePath = input.body.workspacePath;
      if (targetWorkspacePath) {
        setOptimisticRuntimePreferencesByWorkspacePath((current) => {
          const next = { ...current };
          delete next[targetWorkspacePath];
          return next;
        });
      } else {
        setOptimisticRuntimePreferences(undefined);
      }
    },
    onError(caught, input) {
      if (!runtimePreferencesCoordinator.settle(input.stage)) {
        return;
      }
      const targetWorkspacePath = input.body.workspacePath;
      if (targetWorkspacePath) {
        setOptimisticRuntimePreferencesByWorkspacePath((current) => {
          const next = { ...current };
          delete next[targetWorkspacePath];
          return next;
        });
      } else {
        setOptimisticRuntimePreferences(undefined);
      }
      if (syncPairedSessionState()) {
        void fetchCurrentStatus().catch(() => undefined);
      }
      setConnection("offline", errorMessage(caught));
    },
  });
  const pagerRef = useRef<PagerView>(null);
  const isAttachingFilesRef = useRef(false);
  const isAttachingImagesRef = useRef(false);
  const isHandlingScanRef = useRef(false);
  const isModernScannerOpenRef = useRef(false);
  const previewResizeStartWidthRef = useRef(DEFAULT_PREVIEW_PANE_WIDTH);
  const scanPairingGenerationRef = useRef(0);
  /**
   * The single SSE stream this screen ever holds. "run" carries a prompt and
   * the turn-terminal lifecycle; "mirror" is a passive provider transcript
   * tail. Consolidated into one struct so attach/detach sites cannot leave a
   * stale thread-id or close handle behind.
   */
  const activeStreamRef = useRef<
    { kind: "run" | "mirror"; threadId: string; close: () => void } | undefined
  >(undefined);
  const refreshPromiseRef = useRef<Promise<void> | undefined>(undefined);
  const lastStreamActivityAtRef = useRef(0);
  const streamGenerationRef = useRef(0);
  const streamCursorReseedRef = useRef(new Set<string>());
  const snapshotProtocolFailuresRef = useRef(new Map<string, number>());
  const snapshotProtocolPausedThreadsRef = useRef(new Set<string>());
  const snapshotProtocolRetryRef = useRef<{ cancel: () => void; threadId: string } | undefined>(
    undefined,
  );
  const passiveStreamRetryRef = useRef<{ cancel: () => void; threadId: string } | undefined>(
    undefined,
  );
  const messageLoadingLeaseCounterRef = useRef(0);
  const messageLoadingLeaseByThreadRef = useRef(new Map<string, number>());
  const threadStatusPollRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const threadPresenceHeartbeatRef = useRef<ThreadPresenceHeartbeatController | undefined>(
    undefined,
  );
  const [activeThreadPresence, setActiveThreadPresence] = useState<ThreadPresence[]>([]);
  const screenFocusedRef = useRef(true);
  const activeThreadId = useSelector(() => chatStore$.activeThreadId.get());
  const connection = useSelector(() => chatStore$.connection.get());
  const error = useSelector(() => chatStore$.error.get());
  const hasPairedSession = useSelector(() => chatStore$.hasPairedSession.get());

  useEffect(() => {
    const message = connection === "offline" ? pairingRecoveryToastMessage(error) : undefined;
    if (!message) {
      return;
    }
    connectionErrorToastIdRef.current += 1;
    setConnectionErrorToast({ id: connectionErrorToastIdRef.current, message });
  }, [connection, error]);
  const collaborationMode = useSelector(
    () =>
      chatStore$.collaborationModeByThreadId[composerThreadKey(activeThreadId)].get() ??
      (activeThreadId
        ? chatStore$.threadsById[activeThreadId].collaborationMode.get()
        : undefined) ??
      "default",
  );
  const serverUrl = useSelector(() => chatStore$.serverUrl.get());
  const threadMessagesLoadingByThreadId = useSelector(() =>
    chatStore$.threadMessagesLoadingByThreadId.get(),
  );
  const threadStreamReconnectRequest = useSelector(() =>
    chatStore$.threadStreamReconnectRequest.get(),
  );

  const statusQuery = useQuery({
    queryKey: serverStateKeys.status(),
    queryFn: serverStateQueryFns.status,
    enabled: false,
  });
  const threadsQuery = useQuery({
    queryKey: serverStateKeys.threads(),
    queryFn: serverStateQueryFns.threads,
    enabled: false,
  });
  const modelsQuery = useQuery({
    queryKey: serverStateKeys.models(),
    queryFn: serverStateQueryFns.models,
    enabled: false,
  });
  const rateLimitsQuery = useQuery({
    queryKey: serverStateKeys.rateLimits(),
    queryFn: serverStateQueryFns.rateLimits,
    enabled: false,
  });
  const versionQuery = useQuery({
    queryKey: serverStateKeys.version(),
    queryFn: serverStateQueryFns.version,
    enabled: hasPairedSession,
    retry: false,
    staleTime: 60_000,
  });
  const listedActiveThread = activeThreadId
    ? threadsQuery.data?.threads.find((thread) => thread.id === activeThreadId)
    : undefined;
  const listedActiveThreadStreamMode = mobileThreadStreamMode(listedActiveThread, {
    listSource: threadsQuery.data?.source,
  });
  const listedActiveThreadNeedsStreamCapability = listedActiveThreadStreamMode === "run";
  const shouldWaitForStreamCapability =
    listedActiveThreadNeedsStreamCapability && versionQuery.isPending;
  const shouldUseStreamSnapshotV1 =
    listedActiveThreadStreamMode === "run" &&
    versionQuery.data?.capabilities?.streamSnapshotV1 === true;
  const activeThreadDetailQuery = useQuery({
    queryKey: activeThreadId
      ? serverStateKeys.thread(activeThreadId)
      : [...serverStateKeys.threads(), "__inactive__", "detail"],
    queryFn: ({ queryKey }) => serverStateQueryFns.thread(String(queryKey[3] ?? "")),
    enabled: Boolean(
      activeThreadId && !shouldWaitForStreamCapability && !shouldUseStreamSnapshotV1,
    ),
  });
  const queuedInputsQuery = useQuery({
    queryKey: activeThreadId
      ? serverStateKeys.queuedInputs(activeThreadId)
      : [...serverStateKeys.threads(), "__inactive__", "queued-inputs"],
    queryFn: ({ queryKey }) => serverStateQueryFns.queuedInputs(String(queryKey[3] ?? "")),
    enabled: Boolean(activeThreadId),
  });
  const contextWindowQuery = useQuery({
    queryKey: activeThreadId
      ? serverStateKeys.contextWindow(activeThreadId)
      : [...serverStateKeys.threads(), "__inactive__", "context-window"],
    queryFn: ({ queryKey }) => serverStateQueryFns.contextWindow(String(queryKey[3] ?? "")),
    enabled: Boolean(activeThreadId),
  });

  const workspacePath = statusQuery.data?.workspacePath;
  const threads = useMemo(
    () => threadsQuery.data?.threads ?? EMPTY_THREADS,
    [threadsQuery.data?.threads],
  );
  const threadsById = useMemo(() => indexThreadsById(threads), [threads]);
  const models = useMemo(() => modelsQuery.data?.models ?? [], [modelsQuery.data?.models]);
  const rateLimitBuckets = useMemo(
    () => rateLimitsQuery.data?.buckets ?? [],
    [rateLimitsQuery.data?.buckets],
  );
  const activeThread =
    (shouldUseStreamSnapshotV1 ? listedActiveThread : activeThreadDetailQuery.data?.thread) ??
    listedActiveThread ??
    (activeThreadId ? threadsById[activeThreadId] : undefined);
  const activeProvider =
    activeThread?.provider ??
    (activeThreadId ? providerFromThreadId(activeThreadId) : undefined) ??
    "codex";
  const activeThreadStreamMode = mobileThreadStreamMode(activeThread, {
    listSource: threadsQuery.data?.source,
    provider: activeProvider,
  });
  const liveSync = threadLiveSyncPresentation(activeThread, Boolean(activeThreadId));
  const liveSyncSendBlocked = liveSync.sendAction === "block";
  const liveSyncNotice = liveSync.blockReason ?? liveSync.desktopNotice;
  const liveSyncHeaderLabel = liveSync.desktopNotice
    ? `${liveSync.label} · Relay-only`
    : liveSync.label;
  const activeModels = useMemo(
    () => models.filter((model) => (model.provider ?? "codex") === activeProvider),
    [activeProvider, models],
  );
  const activeWorkspacePath = activeThread?.cwd ?? workspacePath;
  const skillsQuery = useQuery({
    queryKey: ["codex-relay-skills", serverUrl, activeWorkspacePath ?? null],
    queryFn: () => listSkills(activeWorkspacePath),
    enabled: Boolean(activeWorkspacePath && hasPairedSession),
    staleTime: 30_000,
  });
  const skills = useMemo(
    () => skillsQuery.data?.skills ?? EMPTY_SKILLS,
    [skillsQuery.data?.skills],
  );
  const skillsLoadState = skillQueryLoadState(skillsQuery);
  const statusPreferences = statusQuery.data?.preferences ?? { runtimeMode: "default" };
  const workspacePreferences = workspacePreferencesForPath(activeWorkspacePath, statusQuery.data);
  const optimisticWorkspacePreferences = activeWorkspacePath
    ? optimisticRuntimePreferencesByWorkspacePath[activeWorkspacePath]
    : optimisticRuntimePreferences;
  const activeRuntimePreferences = runtimePreferencesWithAvailableServiceTier(
    runtimePreferencesForThread(
      activeThread,
      runtimePreferencesForWorkspace(
        optimisticWorkspacePreferences ?? workspacePreferences,
        statusPreferences,
      ),
    ),
  );
  const runtimeMode = activeRuntimePreferences.runtimeMode;
  const selectedModel =
    activeProvider === "codex"
      ? activeRuntimePreferences.model
      : (providerModelByThreadId[composerThreadKey(activeThreadId)] ??
        activeThread?.model ??
        activeModels.find((model) => model.isDefault)?.model);
  const selectedServiceTier = activeRuntimePreferences.serviceTier;
  const selectedReasoningEffort = activeRuntimePreferences.reasoningEffort;
  const changeCollaborationMode = useCallback(
    (mode: ThreadCollaborationMode) => {
      setThreadCollaborationMode(activeThreadId, mode);
    },
    [activeThreadId],
  );
  const messages = activeThreadDetailQuery.data?.messages ?? [];
  const isLoadingSelectedThreadMessages = activeThreadId
    ? threadMessagesLoadingByThreadId[activeThreadId] === true
    : false;
  const activeThreadSnapshotError = activeThreadId
    ? threadSnapshotErrors[activeThreadId]
    : undefined;
  const isLoadingMessages =
    !!activeThreadId && !activeThreadDetailQuery.data && isLoadingSelectedThreadMessages;
  const contextWindowUsage = contextWindowQuery.data?.usage ?? undefined;
  const queuedPrompts = useMemo(
    () => queuedInputsQuery.data?.inputs ?? [],
    [queuedInputsQuery.data?.inputs],
  );
  const pendingInputRequest = activeThreadDetailQuery.data?.pendingInputRequests?.[0];
  const isRunning = activeThread?.state === "running";
  const concurrentTurnWarning = concurrentTurnMessage(activeThread);
  const otherClientPresence = activeThreadPresence.find(
    (presence): presence is Extract<ThreadPresence, { evidence: "client_heartbeat" }> =>
      presence.evidence === "client_heartbeat",
  );
  const desktopRuntimeConnected = activeThreadPresence.some(
    (presence) => presence.evidence === "runtime_connected",
  );
  const presenceNotice = otherClientPresence
    ? otherClientPresence.state === "composing"
      ? "Another paired client is composing in this task."
      : otherClientPresence.state === "viewing"
        ? "Another paired client is viewing this task."
        : "Another paired client has this task open in the background."
    : desktopRuntimeConnected
      ? "Desktop Sync Canary verified this shared runtime."
      : undefined;
  const [webPreviewTargetsByThreadId, setWebPreviewTargetsByThreadId] = useState<
    Record<string, WebPreviewTarget | undefined>
  >({});

  useEffect(() => {
    threadPresenceHeartbeatRef.current?.stop();
    threadPresenceHeartbeatRef.current = undefined;
    setActiveThreadPresence([]);
    if (!activeThreadId || !hasPairedSession || connection !== "connected") {
      return undefined;
    }

    const clientId = getClientSessionId();
    let disposed = false;
    const heartbeat = createThreadPresenceHeartbeat({
      readPresence() {
        const isBackground = AppState.currentState !== "active" || !screenFocusedRef.current;
        const isComposing =
          !isBackground &&
          (Boolean(getComposerDraft(activeThreadId).trim()) ||
            getComposerAttachments(activeThreadId).length > 0 ||
            getComposerSkills(activeThreadId).length > 0);
        const lastConfirmedSeq = threadStreamCursor.get(activeThreadId)?.lastSeq;
        return {
          clientId,
          ...(lastConfirmedSeq === undefined ? {} : { lastConfirmedSeq }),
          state: isBackground ? "background" : isComposing ? "composing" : "viewing",
          threadId: activeThreadId,
        };
      },
      async send({ threadId, ...presence }) {
        const response = await heartbeatThreadPresence(threadId, presence);
        if (!disposed) {
          setActiveThreadPresence(
            response.presence.filter((item) => item.clientId !== response.selfClientId),
          );
        }
        return response;
      },
    });
    threadPresenceHeartbeatRef.current = heartbeat;
    void heartbeat.start();

    return () => {
      disposed = true;
      heartbeat.stop();
      if (threadPresenceHeartbeatRef.current === heartbeat) {
        threadPresenceHeartbeatRef.current = undefined;
      }
      void clearThreadPresence(activeThreadId, clientId).catch(() => undefined);
    };
  }, [activeThreadId, connection, hasPairedSession, threadStreamCursor]);

  const activeWebPreviewTarget = activeThreadId
    ? webPreviewTargetsByThreadId[activeThreadId]
    : undefined;
  const applyStatusFromServer = useCallback(
    (status: Awaited<ReturnType<typeof serverStateQueryFns.status>>) => {
      setStatusState(queryClient, status);
    },
    [queryClient],
  );

  const clearQueuedPrompts = useCallback(
    (threadId = chatStore$.activeThreadId.peek()) => {
      if (threadId) {
        setQueuedInputsState(queryClient, threadId, []);
      }
    },
    [queryClient],
  );

  function markQueuedPromptStarted(threadId: string, prompt?: string) {
    const queuedPrompts =
      queryClient.getQueryData<Awaited<ReturnType<typeof serverStateQueryFns.queuedInputs>>>(
        serverStateKeys.queuedInputs(threadId),
      )?.inputs ?? [];
    if (!prompt || queuedPrompts.length === 0) {
      return;
    }
    const index = queuedPrompts.findIndex(
      (item) => prompt === item.prompt || prompt.startsWith(item.prompt),
    );
    if (index === -1) {
      return;
    }
    const next = queuedPrompts.filter((_, itemIndex) => itemIndex !== index);
    setQueuedInputsState(queryClient, threadId, next);
  }

  function removeQueuedPromptFromState(item: QueuedComposerPrompt) {
    if (!activeThreadId) {
      return;
    }
    const current =
      queryClient.getQueryData<Awaited<ReturnType<typeof serverStateQueryFns.queuedInputs>>>(
        serverStateKeys.queuedInputs(activeThreadId),
      )?.inputs ?? [];
    const next = current.filter((queued) => queued.id !== item.id);
    setQueuedInputsState(queryClient, activeThreadId, next);
  }

  const syncPairedSessionState = useCallback(() => {
    const hasSession = hasCodexRelaySession();
    setHasPairedSession(hasSession);
    if (!hasSession) {
      clearServerState(queryClient);
      resetChatSessionState();
    }
    return hasSession;
  }, [queryClient]);

  const clearThreadStatusPoll = useCallback(() => {
    if (!threadStatusPollRef.current) {
      return;
    }
    clearTimeout(threadStatusPollRef.current);
    threadStatusPollRef.current = undefined;
  }, []);

  const beginThreadMessagesLoading = useCallback((threadId: string) => {
    const lease = messageLoadingLeaseCounterRef.current + 1;
    messageLoadingLeaseCounterRef.current = lease;
    messageLoadingLeaseByThreadRef.current.set(threadId, lease);
    setThreadMessagesLoading(threadId, true);
    return lease;
  }, []);

  const finishThreadMessagesLoading = useCallback((threadId: string, lease: number) => {
    if (messageLoadingLeaseByThreadRef.current.get(threadId) !== lease) {
      return;
    }
    messageLoadingLeaseByThreadRef.current.delete(threadId);
    setThreadMessagesLoading(threadId, false);
  }, []);

  const clearThreadMessagesLoadingState = useCallback((threadId: string) => {
    messageLoadingLeaseByThreadRef.current.delete(threadId);
    setThreadMessagesLoading(threadId, false);
  }, []);

  const clearSnapshotProtocolRetry = useCallback((threadId?: string) => {
    const retry = snapshotProtocolRetryRef.current;
    if (!retry || (threadId && retry.threadId !== threadId)) {
      return;
    }
    snapshotProtocolRetryRef.current = undefined;
    retry.cancel();
    snapshotProtocolPausedThreadsRef.current.delete(retry.threadId);
    snapshotProtocolFailuresRef.current.delete(retry.threadId);
  }, []);

  const clearPassiveStreamRetry = useCallback((threadId?: string) => {
    const retry = passiveStreamRetryRef.current;
    if (!retry || (threadId && retry.threadId !== threadId)) {
      return;
    }
    passiveStreamRetryRef.current = undefined;
    retry.cancel();
  }, []);

  const detachCurrentStream = useCallback(() => {
    clearPassiveStreamRetry();
    clearSnapshotProtocolRetry();
    streamGenerationRef.current += 1;
    activeStreamRef.current?.close();
    activeStreamRef.current = undefined;
  }, [clearPassiveStreamRetry, clearSnapshotProtocolRetry]);

  const markStreamActivity = useCallback(() => {
    lastStreamActivityAtRef.current = Date.now();
  }, []);

  const syncThreadSnapshotDetail = useCallback(
    async (
      threadId: string,
      expected?: {
        barrierSeq: number;
        isCurrent?: () => boolean;
        onFailure?: (message: string, kind: "protocol" | "transport") => void;
        runtimeId: string;
      },
    ): Promise<ThreadDetailWithStreamCursor | undefined> => {
      const loadingLease = beginThreadMessagesLoading(threadId);
      try {
        const response = expected
          ? await getThread(threadId, {
              barrierSeq: expected.barrierSeq,
              runtimeId: expected.runtimeId,
            })
          : await fetchThreadState(queryClient, threadId);
        if (
          expected &&
          (response.runtimeId !== expected.runtimeId ||
            response.snapshotSeq === undefined ||
            response.snapshotSeq < expected.barrierSeq)
        ) {
          throw new Error(
            "Agent Relay returned a snapshot that does not cover the attached stream barrier.",
          );
        }
        if (expected?.isCurrent && !expected.isCurrent()) {
          return undefined;
        }
        if (response.runtimeId && response.snapshotSeq !== undefined) {
          threadStreamCursor.seed({
            runtimeId: response.runtimeId,
            snapshotSeq: response.snapshotSeq,
            threadId,
          });
        }
        syncPairedSessionState();
        setThreadSnapshotErrors((current) =>
          updateThreadSnapshotError(current, threadId, undefined),
        );
        if (chatStore$.activeThreadId.peek() !== threadId) {
          return response;
        }
        setThreadDetailState(
          queryClient,
          response.thread,
          response.messages,
          response.pendingInputRequests,
        );
        const refreshThreadMetadata = Promise.all([
          fetchQueuedInputsState(queryClient, threadId).catch(() => undefined),
          fetchContextWindowState(queryClient, threadId).catch(() => undefined),
          fetchThreadGoalState(queryClient, threadId).catch(() => undefined),
        ]);
        setConnection("connected");
        if (expected) {
          void refreshThreadMetadata;
          return response;
        }
        await refreshThreadMetadata;
        return response;
      } catch (caught) {
        if (expected?.isCurrent && !expected.isCurrent()) {
          return undefined;
        }
        syncPairedSessionState();
        setThreadSnapshotErrors((current) =>
          updateThreadSnapshotError(current, threadId, errorMessage(caught)),
        );
        expected?.onFailure?.(
          errorMessage(caught),
          caught instanceof Error &&
            (caught.name === "ZodError" ||
              caught.message ===
                "Agent Relay returned a snapshot that does not cover the attached stream barrier.")
            ? "protocol"
            : "transport",
        );
        return undefined;
      } finally {
        finishThreadMessagesLoading(threadId, loadingLease);
      }
    },
    [
      beginThreadMessagesLoading,
      finishThreadMessagesLoading,
      queryClient,
      syncPairedSessionState,
      threadStreamCursor,
    ],
  );

  const syncThreadSnapshot = useCallback(
    async (threadId: string) => (await syncThreadSnapshotDetail(threadId))?.thread.state,
    [syncThreadSnapshotDetail],
  );

  const identifyThreadStreamEvent = useCallback(
    (threadId: string, metadata: ThreadStreamEventMetadata | undefined) => {
      if (!metadata) {
        return undefined;
      }
      const cursor = threadStreamCursor.get(threadId);
      const runtimeId = metadata.runtimeId ?? cursor?.runtimeId;
      if (!cursor || !runtimeId) {
        return undefined;
      }
      return {
        eventId: metadata.eventId,
        runtimeId,
        seq: metadata.seq,
        threadId,
      };
    },
    [threadStreamCursor],
  );

  const decideThreadStreamEvent = useCallback(
    (threadId: string, metadata: ThreadStreamEventMetadata | undefined) => {
      const identity = identifyThreadStreamEvent(threadId, metadata);
      return identity ? threadStreamCursor.decide(identity) : undefined;
    },
    [identifyThreadStreamEvent, threadStreamCursor],
  );

  const commitThreadStreamEvent = useCallback(
    (threadId: string, metadata: ThreadStreamEventMetadata | undefined) => {
      const identity = identifyThreadStreamEvent(threadId, metadata);
      return identity ? threadStreamCursor.commit(identity) : undefined;
    },
    [identifyThreadStreamEvent, threadStreamCursor],
  );

  const reseedThreadStreamCursor = useCallback(
    (threadId: string) => {
      if (streamCursorReseedRef.current.has(threadId)) {
        return;
      }
      streamCursorReseedRef.current.add(threadId);
      void syncThreadSnapshot(threadId).finally(() => {
        streamCursorReseedRef.current.delete(threadId);
      });
    },
    [syncThreadSnapshot],
  );

  const scheduleThreadStatusPoll = useCallback(
    (threadId: string) => {
      clearThreadStatusPoll();
      threadStatusPollRef.current = setTimeout(() => {
        threadStatusPollRef.current = undefined;
        if (chatStore$.activeThreadId.peek() !== threadId) {
          return;
        }
        void syncThreadSnapshot(threadId).then((state) => {
          if (state === "running" && chatStore$.activeThreadId.peek() === threadId) {
            scheduleThreadStatusPoll(threadId);
          }
        });
      }, 1500);
    },
    [clearThreadStatusPoll, syncThreadSnapshot],
  );

  const loadThread = useCallback(
    async (threadId: string) => {
      detachCurrentStream();
      setActiveThread(threadId);
      const listedResponse = queryClient.getQueryData<ListThreadsResponse>(
        serverStateKeys.threads(),
      );
      const listedThread = listedResponse?.threads.find((thread) => thread.id === threadId);
      const listedThreadStreamMode = mobileThreadStreamMode(listedThread, {
        listSource: listedResponse?.source,
      });
      const supportsStreamSnapshotV1 =
        queryClient.getQueryData<VersionResponse>(serverStateKeys.version())?.capabilities
          ?.streamSnapshotV1 === true;
      if (supportsStreamSnapshotV1 && listedThreadStreamMode === "run") {
        requestThreadStreamReconnect(threadId);
        return;
      }
      const state = await syncThreadSnapshot(threadId);
      if (state === "running" && listedThreadStreamMode) {
        requestThreadStreamReconnect(threadId);
        return;
      }
      clearThreadStatusPoll();
      if (chatStore$.activeThreadId.peek() === threadId) {
        setThreadRunningState(queryClient, threadId, false);
      }
    },
    [clearThreadStatusPoll, detachCurrentStream, queryClient, syncThreadSnapshot],
  );

  const refreshUsageStatus = useCallback(
    async (threadId = chatStore$.activeThreadId.peek()) => {
      const rateLimitsResponse = await safeAsyncValue(() => fetchRateLimitsState(queryClient));
      const contextResponse = threadId
        ? await safeAsyncValue(() => fetchContextWindowState(queryClient, threadId))
        : undefined;
      if (rateLimitsResponse) {
        queryClient.setQueryData(serverStateKeys.rateLimits(), rateLimitsResponse);
      }
      if (threadId && contextResponse) {
        queryClient.setQueryData(serverStateKeys.contextWindow(threadId), contextResponse);
      }
    },
    [queryClient],
  );

  const refresh = useCallback(async () => {
    if (refreshPromiseRef.current) {
      return refreshPromiseRef.current;
    }

    const request = (async () => {
      if (chatStore$.connection.peek() !== "checking") {
        setConnection("checking");
      }
      syncPairedSessionState();
      setServerUrl(getCodexRelayServerUrl());
      try {
        await refreshSession().catch(() => false);
        syncPairedSessionState();
        const [status, response, modelsResponse, rateLimitsResponse] = await Promise.all([
          fetchCurrentStatus(),
          fetchThreadsState(queryClient),
          fetchModelsState(queryClient),
          fetchRateLimitsState(queryClient).catch(() => undefined),
          queryClient
            .fetchQuery({
              queryKey: serverStateKeys.version(),
              queryFn: serverStateQueryFns.version,
              staleTime: 60_000,
            })
            .catch(() => undefined),
        ]);
        applyStatusFromServer(status);
        setThreadsState(queryClient, response.threads, response.source);
        queryClient.setQueryData(serverStateKeys.models(), modelsResponse);
        if (rateLimitsResponse) {
          queryClient.setQueryData(serverStateKeys.rateLimits(), rateLimitsResponse);
        }
        setConnection("connected");

        const currentActiveThreadId = chatStore$.activeThreadId.peek();
        const hasCurrentActiveThread =
          !!currentActiveThreadId &&
          response.threads.some((thread) => thread.id === currentActiveThreadId);
        const missingActiveThreadState =
          currentActiveThreadId && !hasCurrentActiveThread
            ? await syncThreadSnapshot(currentActiveThreadId)
            : undefined;
        if (chatStore$.activeThreadId.peek() !== currentActiveThreadId) {
          return;
        }
        const missingActiveThreadRestored = Boolean(missingActiveThreadState);
        const nextActiveThreadId = activeThreadAfterRefresh({
          currentActiveThreadId,
          missingActiveThreadRestored,
          threads: response.threads,
        });

        if (nextActiveThreadId !== currentActiveThreadId) {
          setActiveThread(nextActiveThreadId);
        }
        if (nextActiveThreadId && !missingActiveThreadRestored) {
          await loadThread(nextActiveThreadId);
        } else if (nextActiveThreadId && missingActiveThreadState === "running") {
          requestThreadStreamReconnect(nextActiveThreadId);
        }
      } catch (caught) {
        syncPairedSessionState();
        setConnection("offline", errorMessage(caught));
      }
    })();
    refreshPromiseRef.current = request;
    void request.finally(() => {
      if (refreshPromiseRef.current === request) {
        refreshPromiseRef.current = undefined;
      }
    });
    return request;
  }, [
    applyStatusFromServer,
    fetchCurrentStatus,
    loadThread,
    queryClient,
    syncPairedSessionState,
    syncThreadSnapshot,
  ]);

  const keepConnectionIfSessionIsValid = useCallback(
    async (fallbackError: string) => {
      try {
        await refreshSession().catch(() => false);
        syncPairedSessionState();
        const status = await fetchCurrentStatus();
        applyStatusFromServer(status);
        setConnection("connected");
      } catch (caught) {
        syncPairedSessionState();
        setConnection("offline", caught instanceof Error ? caught.message : fallbackError);
      }
    },
    [applyStatusFromServer, fetchCurrentStatus, syncPairedSessionState],
  );

  const canUseBarrierSnapshot = useCallback(
    (threadId: string) => {
      if (
        queryClient.getQueryData<VersionResponse>(serverStateKeys.version())?.capabilities
          ?.streamSnapshotV1 !== true
      ) {
        return false;
      }
      const detail = queryClient.getQueryData<ThreadDetailResponse>(
        serverStateKeys.thread(threadId),
      );
      const listedResponse = queryClient.getQueryData<ListThreadsResponse>(
        serverStateKeys.threads(),
      );
      const listed = listedResponse?.threads.find((thread) => thread.id === threadId);
      return [detail?.thread, listed].some(
        (thread) =>
          mobileThreadStreamMode(thread, { listSource: listedResponse?.source }) === "run",
      );
    },
    [queryClient],
  );

  const reconnectPassiveWatcher = useCallback(
    (threadId: string) => {
      if (chatStore$.activeThreadId.peek() !== threadId) {
        return;
      }
      const listedResponse = queryClient.getQueryData<ListThreadsResponse>(
        serverStateKeys.threads(),
      );
      const detail = queryClient.getQueryData<ThreadDetailResponse>(
        serverStateKeys.thread(threadId),
      );
      const thread =
        detail?.thread ?? listedResponse?.threads.find((candidate) => candidate.id === threadId);
      const provider = thread?.provider ?? providerFromThreadId(threadId) ?? "codex";
      if (
        mobileThreadStreamMode(thread, {
          listSource: listedResponse?.source,
          provider,
        }) === "mirror"
      ) {
        requestThreadStreamReconnect(threadId);
      }
    },
    [queryClient],
  );

  const recoverPassiveThreadStream = useCallback(
    (threadId: string, streamGeneration: number) => {
      if (
        streamGeneration !== streamGenerationRef.current ||
        chatStore$.activeThreadId.peek() !== threadId ||
        passiveStreamRetryRef.current?.threadId === threadId
      ) {
        return;
      }
      passiveStreamRetryRef.current?.cancel();
      setConnection("checking");
      const cancel = startPassiveThreadStreamReconnect(() => {
        if (passiveStreamRetryRef.current?.threadId === threadId) {
          passiveStreamRetryRef.current = undefined;
        }
        void (async () => {
          await refreshSession().catch(() => false);
          syncPairedSessionState();
          await syncThreadSnapshot(threadId);
          if (
            streamGeneration !== streamGenerationRef.current ||
            !screenFocusedRef.current ||
            chatStore$.activeThreadId.peek() !== threadId
          ) {
            return;
          }
          const listedResponse = queryClient.getQueryData<ListThreadsResponse>(
            serverStateKeys.threads(),
          );
          const detail = queryClient.getQueryData<ThreadDetailResponse>(
            serverStateKeys.thread(threadId),
          );
          const thread =
            detail?.thread ??
            listedResponse?.threads.find((candidate) => candidate.id === threadId);
          const provider = thread?.provider ?? providerFromThreadId(threadId) ?? "codex";
          if (
            mobileThreadStreamMode(thread, {
              listSource: listedResponse?.source,
              provider,
            }) !== undefined
          ) {
            requestThreadStreamReconnect(threadId);
          }
        })();
      });
      passiveStreamRetryRef.current = { cancel, threadId };
    },
    [queryClient, syncPairedSessionState, syncThreadSnapshot],
  );

  const recoverThreadAfterStreamLoss = useCallback(
    async (threadId: string, fallbackError: string) => {
      if (hasCodexRelaySession()) {
        setConnection("checking");
      }
      await refreshSession().catch(() => false);
      syncPairedSessionState();
      if (canUseBarrierSnapshot(threadId) && chatStore$.activeThreadId.peek() === threadId) {
        if (!queryClient.getQueryData<ThreadDetailResponse>(serverStateKeys.thread(threadId))) {
          threadStreamCursor.reset(threadId);
        }
        requestThreadStreamReconnect(threadId);
        return;
      }
      const state = await syncThreadSnapshot(threadId);
      if (state === "running" && chatStore$.activeThreadId.peek() === threadId) {
        const thread = queryClient.getQueryData<
          Awaited<ReturnType<typeof serverStateQueryFns.thread>>
        >(serverStateKeys.thread(threadId))?.thread;
        const listedResponse = queryClient.getQueryData<ListThreadsResponse>(
          serverStateKeys.threads(),
        );
        if (mobileThreadStreamMode(thread, { listSource: listedResponse?.source }) !== undefined) {
          requestThreadStreamReconnect(threadId);
          return;
        }
        scheduleThreadStatusPoll(threadId);
        return;
      }
      if (state) {
        clearThreadStatusPoll();
        return;
      }
      await keepConnectionIfSessionIsValid(fallbackError);
    },
    [
      clearThreadStatusPoll,
      canUseBarrierSnapshot,
      keepConnectionIfSessionIsValid,
      queryClient,
      scheduleThreadStatusPoll,
      syncPairedSessionState,
      syncThreadSnapshot,
      threadStreamCursor,
    ],
  );

  const recoverThreadAfterReplayGap = useCallback(
    async (threadId: string) => {
      setConnection("checking");
      if (canUseBarrierSnapshot(threadId) && chatStore$.activeThreadId.peek() === threadId) {
        threadStreamCursor.reset(threadId);
        requestThreadStreamReconnect(threadId);
        return;
      }
      const result = await recoverThreadEventReplayGap({
        fetchSnapshotAndReseed: () => syncThreadSnapshot(threadId),
        isActiveThread: () => chatStore$.activeThreadId.peek() === threadId,
        reconnect: () => requestThreadStreamReconnect(threadId),
        resetCursor: () => threadStreamCursor.reset(threadId),
      });
      if (result === "failed") {
        await keepConnectionIfSessionIsValid("Unable to reload this conversation snapshot.");
      }
    },
    [canUseBarrierSnapshot, keepConnectionIfSessionIsValid, syncThreadSnapshot, threadStreamCursor],
  );

  const recoverPromptRunAfterEarlyStreamLoss = useCallback(
    async (threadId: string, fallbackError: string, restorePrompt: () => void) => {
      const state = await syncThreadSnapshot(threadId);
      if (state === "running") {
        requestThreadStreamReconnect(threadId);
        return;
      }

      setThreadRunningState(queryClient, threadId, false);
      clearQueuedPrompts(threadId);
      setQueuedInputsState(queryClient, threadId, []);
      restorePrompt();

      if (state) {
        setConnection("connected");
        return;
      }

      void keepConnectionIfSessionIsValid(fallbackError);
    },
    [clearQueuedPrompts, keepConnectionIfSessionIsValid, queryClient, syncThreadSnapshot],
  );

  const attachRunningThreadStream = useCallback(
    async (threadId: string) => {
      detachCurrentStream();
      const streamGeneration = streamGenerationRef.current + 1;
      streamGenerationRef.current = streamGeneration;
      const existingCursor = threadStreamCursor.get(threadId);
      const usesStreamSnapshotV1 = canUseBarrierSnapshot(threadId);
      let attachmentCancelled = false;
      let closeStream: () => void = () => undefined;
      let clearBarrierWatchdog: () => void = () => undefined;
      const closeSynchronizedStream = () => {
        attachmentCancelled = true;
        clearBarrierWatchdog();
        closeStream();
        if (usesStreamSnapshotV1) {
          clearThreadMessagesLoadingState(threadId);
        }
      };
      activeStreamRef.current = {
        kind: "run",
        threadId,
        close: closeSynchronizedStream,
      };
      if (usesStreamSnapshotV1) {
        const attachLoadingLease = beginThreadMessagesLoading(threadId);
        try {
          await queryClient.cancelQueries({
            exact: true,
            queryKey: serverStateKeys.thread(threadId),
          });
        } catch (caught) {
          finishThreadMessagesLoading(threadId, attachLoadingLease);
          if (streamGeneration === streamGenerationRef.current) {
            activeStreamRef.current = undefined;
            setThreadSnapshotErrors((current) =>
              updateThreadSnapshotError(current, threadId, errorMessage(caught)),
            );
          }
          return;
        }
        if (
          attachmentCancelled ||
          streamGeneration !== streamGenerationRef.current ||
          activeStreamRef.current?.close !== closeSynchronizedStream
        ) {
          finishThreadMessagesLoading(threadId, attachLoadingLease);
          return;
        }
        threadStreamCursor.reset(threadId);
      }
      let syncPhase: "awaiting-attached" | "snapshotting" | "live" = usesStreamSnapshotV1
        ? "awaiting-attached"
        : "live";
      let attachedRuntimeId: string | undefined;
      const bufferedSyncEvents: BufferedThreadRunStreamEvent[] = [];
      let bufferedSyncEventBytes = 0;
      let receivedStreamEvent = false;
      let recoveringReplayGap = false;
      let sawTerminalStreamEvent = false;
      markStreamActivity();
      setThreadRunningState(queryClient, threadId, true);
      setConnection("connected");
      clearThreadStatusPoll();

      const recoverSynchronizedStream = (message: string) => {
        if (recoveringReplayGap || streamGeneration !== streamGenerationRef.current) {
          return;
        }
        recoveringReplayGap = true;
        clearBarrierWatchdog();
        clearThreadMessagesLoadingState(threadId);
        setThreadSnapshotErrors((current) => updateThreadSnapshotError(current, threadId, message));
        closeSynchronizedStream();
        if (activeStreamRef.current?.threadId === threadId) {
          activeStreamRef.current = undefined;
        }
        const recovery = threadSyncRecoveryAfterFailure(
          snapshotProtocolFailuresRef.current.get(threadId) ?? 0,
          "protocol",
        );
        if (recovery.protocolFailures > 0) {
          snapshotProtocolFailuresRef.current.set(threadId, recovery.protocolFailures);
        } else {
          snapshotProtocolFailuresRef.current.delete(threadId);
        }
        if (recovery.retry === "delayed") {
          clearSnapshotProtocolRetry();
          snapshotProtocolPausedThreadsRef.current.add(threadId);
          threadStreamCursor.reset(threadId);
          setThreadSnapshotErrors((current) =>
            updateThreadSnapshotError(
              current,
              threadId,
              `${message} Live sync will retry automatically after a short backoff.`,
            ),
          );
          setConnection("connected");
          const cancel = startThreadSyncProtocolRetry(() => {
            if (snapshotProtocolRetryRef.current?.threadId === threadId) {
              snapshotProtocolRetryRef.current = undefined;
            }
            snapshotProtocolPausedThreadsRef.current.delete(threadId);
            snapshotProtocolFailuresRef.current.delete(threadId);
            if (
              streamGeneration === streamGenerationRef.current &&
              screenFocusedRef.current &&
              chatStore$.activeThreadId.peek() === threadId
            ) {
              requestThreadStreamReconnect(threadId);
            }
          });
          snapshotProtocolRetryRef.current = { cancel, threadId };
          return;
        }
        void recoverThreadAfterReplayGap(threadId);
      };

      const recoverTransportStream = (message: string) => {
        if (recoveringReplayGap || streamGeneration !== streamGenerationRef.current) {
          return;
        }
        const recovery = threadSyncRecoveryAfterFailure(
          snapshotProtocolFailuresRef.current.get(threadId) ?? 0,
          "transport",
        );
        if (recovery.protocolFailures === 0) {
          snapshotProtocolFailuresRef.current.delete(threadId);
        }
        recoveringReplayGap = true;
        clearBarrierWatchdog();
        clearThreadMessagesLoadingState(threadId);
        closeSynchronizedStream();
        if (activeStreamRef.current?.threadId === threadId) {
          activeStreamRef.current = undefined;
        }
        void recoverThreadAfterStreamLoss(threadId, message);
      };

      const applyLiveEvent = (
        event: StreamThreadRunEvent,
        metadata: ThreadStreamEventMetadata | undefined,
        preserveExistingCreated = false,
      ) => {
        if (event.type === "thread.sync.attached") {
          recoverSynchronizedStream("Agent Relay sent a duplicate stream attachment barrier.");
          return false;
        }
        if (
          usesStreamSnapshotV1 &&
          (metadata?.seq === undefined || metadata.runtimeId !== attachedRuntimeId)
        ) {
          recoverSynchronizedStream(
            "Agent Relay sent an event without the attached stream cursor.",
          );
          return false;
        }
        if (
          usesStreamSnapshotV1 &&
          event.type === "thread.message.delta" &&
          event.offset === undefined
        ) {
          recoverSynchronizedStream("Agent Relay sent a stream delta without an offset.");
          return false;
        }
        const cursorDecision = decideThreadStreamEvent(threadId, metadata);
        if (cursorDecision && !cursorDecision.apply) {
          if (cursorDecision.reason === "runtime-mismatch") {
            recoverSynchronizedStream("Agent Relay stream runtime changed during attachment.");
            return false;
          }
          return true;
        }
        let applyFailed = false;
        let eventApplied = false;
        handleThreadRunStreamEvent(event, {
          fallbackThreadId: threadId,
          applyEvent: (streamEvent) => {
            const result = applyStreamEventToServerState(queryClient, streamEvent, {
              preserveExistingCreated,
            });
            if (
              (usesStreamSnapshotV1 || streamEvent.type === "thread.message.delta") &&
              (result === "conflict" || result === "missing")
            ) {
              applyFailed = true;
              recoverSynchronizedStream(
                result === "missing"
                  ? "Agent Relay stream referenced a message missing from the snapshot."
                  : "Agent Relay stream delta conflicted with the current snapshot.",
              );
              return;
            }
            eventApplied = true;
          },
          onPreviewTarget(previewThreadId, target) {
            setWebPreviewTargetsByThreadId((current) => ({
              ...current,
              [previewThreadId]: target,
            }));
          },
          onReplayGap(replayThreadId) {
            recoverTransportStream(
              `Agent Relay cannot replay the retained events for ${replayThreadId}.`,
            );
          },
          onTerminal(terminalThreadId, terminalEvent) {
            sawTerminalStreamEvent = true;
            completeThreadRunSession({
              threadId: terminalThreadId,
              clearQueuedPrompts,
              onSuccessfulCompletion: recordSuccessfulAiConversationForReviewPrompt,
              setQueuedInputs: (queuedThreadId, inputs) =>
                setQueuedInputsState(queryClient, queuedThreadId, inputs),
              setRunning: (isRunning) =>
                setThreadRunningState(queryClient, terminalThreadId, isRunning),
              terminalEvent,
              refreshUsageStatus,
            });
          },
        });
        if (!applyFailed && eventApplied) {
          commitThreadStreamEvent(threadId, metadata);
        }
        return !applyFailed;
      };

      if (usesStreamSnapshotV1) {
        clearBarrierWatchdog = startThreadSyncBarrierWatchdog(() => {
          recoverTransportStream(
            "Agent Relay did not send a stream attachment barrier within 15 seconds.",
          );
        });
      }
      const afterSeq = usesStreamSnapshotV1 ? undefined : existingCursor?.lastSeq;
      const close = streamThreadRun(
        threadId,
        usesStreamSnapshotV1 ? { syncProtocol: 1 } : afterSeq === undefined ? {} : { afterSeq },
        {
          onEvent(event, metadata) {
            if (streamGeneration !== streamGenerationRef.current) {
              return;
            }
            markStreamActivity();
            receivedStreamEvent = true;
            if (usesStreamSnapshotV1 && event.type === "thread.sync.attached") {
              clearBarrierWatchdog();
              if (syncPhase !== "awaiting-attached" || event.threadId !== threadId) {
                recoverSynchronizedStream(
                  "Agent Relay returned an invalid stream attachment barrier.",
                );
                return;
              }
              attachedRuntimeId = event.runtimeId;
              syncPhase = "snapshotting";
              void syncThreadSnapshotDetail(threadId, {
                barrierSeq: event.barrierSeq,
                isCurrent: () =>
                  streamGeneration === streamGenerationRef.current &&
                  chatStore$.activeThreadId.peek() === threadId &&
                  !recoveringReplayGap,
                onFailure: (message, kind) => {
                  if (kind === "protocol") {
                    recoverSynchronizedStream(message);
                  } else {
                    recoverTransportStream(message);
                  }
                },
                runtimeId: event.runtimeId,
              }).then((response) => {
                if (
                  !response ||
                  recoveringReplayGap ||
                  streamGeneration !== streamGenerationRef.current
                ) {
                  if (
                    !response &&
                    streamGeneration === streamGenerationRef.current &&
                    chatStore$.activeThreadId.peek() === threadId
                  ) {
                    recoverSynchronizedStream("Unable to load the attached conversation snapshot.");
                  }
                  return;
                }
                const reconciled = eventsAfterThreadSnapshot(bufferedSyncEvents.splice(0), {
                  barrierSeq: event.barrierSeq,
                  runtimeId: event.runtimeId,
                  snapshotSeq: response.snapshotSeq!,
                });
                if (!reconciled.ok) {
                  recoverSynchronizedStream(`Agent Relay ${reconciled.message}`);
                  return;
                }
                for (const entry of reconciled.events) {
                  if (
                    !applyLiveEvent(
                      entry.event,
                      {
                        eventId: entry.eventId,
                        runtimeId: entry.runtimeId,
                        seq: entry.seq,
                      },
                      true,
                    )
                  ) {
                    return;
                  }
                }
                syncPhase = "live";
                clearSnapshotProtocolRetry(threadId);
                snapshotProtocolFailuresRef.current.delete(threadId);
                snapshotProtocolPausedThreadsRef.current.delete(threadId);
                const currentState = queryClient.getQueryData<ThreadDetailResponse>(
                  serverStateKeys.thread(threadId),
                )?.thread.state;
                if (currentState && currentState !== "running") {
                  sawTerminalStreamEvent = true;
                  closeSynchronizedStream();
                  if (activeStreamRef.current?.threadId === threadId) {
                    activeStreamRef.current = undefined;
                  }
                  void refreshUsageStatus(threadId).catch(() => undefined);
                  reconnectPassiveWatcher(threadId);
                  return;
                }
              });
              return;
            }
            if (usesStreamSnapshotV1 && syncPhase === "awaiting-attached") {
              recoverSynchronizedStream(threadSyncEventBeforeAttachmentError(event)!);
              return;
            }
            if (usesStreamSnapshotV1 && syncPhase === "snapshotting") {
              const bufferedEntry: BufferedThreadRunStreamEvent = {
                event,
                eventId: metadata?.eventId,
                runtimeId: metadata?.runtimeId,
                seq: metadata?.seq,
              };
              const nextBuffer = nextThreadSyncSnapshotBufferSize(
                bufferedSyncEventBytes,
                bufferedEntry,
              );
              if (bufferedSyncEvents.length >= 2_000 || !nextBuffer.accepted) {
                recoverSynchronizedStream("Agent Relay stream exceeded the snapshot buffer limit.");
                return;
              }
              bufferedSyncEventBytes = nextBuffer.nextBytes;
              bufferedSyncEvents.push(bufferedEntry);
              return;
            }
            applyLiveEvent(event, metadata);
          },
          onError(caught) {
            clearBarrierWatchdog();
            if (streamGeneration !== streamGenerationRef.current) {
              return;
            }
            if (recoveringReplayGap) {
              return;
            }
            if (usesStreamSnapshotV1) {
              if (caught.message === "Agent Relay server returned an invalid stream event.") {
                recoverSynchronizedStream(caught.message);
              } else {
                recoverTransportStream(caught.message);
              }
              return;
            }
            activeStreamRef.current?.close();
            activeStreamRef.current = undefined;
            if (receivedStreamEvent) {
              void recoverThreadAfterStreamLoss(threadId, caught.message);
              return;
            }
            void recoverThreadAfterStreamLoss(threadId, caught.message);
          },
          onClose() {
            clearBarrierWatchdog();
            if (streamGeneration !== streamGenerationRef.current) {
              return;
            }
            if (recoveringReplayGap) {
              activeStreamRef.current = undefined;
              return;
            }
            if (usesStreamSnapshotV1 && !sawTerminalStreamEvent) {
              recoverTransportStream(
                syncPhase === "awaiting-attached"
                  ? "Agent Relay stream closed before the snapshot barrier attached."
                  : syncPhase === "snapshotting"
                    ? "Agent Relay stream closed while the conversation snapshot was loading."
                    : "Agent Relay stream closed before the running thread completed.",
              );
              return;
            }
            activeStreamRef.current = undefined;
            if (!receivedStreamEvent) {
              void recoverThreadAfterStreamLoss(
                threadId,
                "Agent Relay stream closed before the running thread attached.",
              );
              return;
            }
            if (!sawTerminalStreamEvent) {
              void recoverThreadAfterStreamLoss(
                threadId,
                "Agent Relay stream closed before the running thread completed.",
              );
              return;
            }
            void refreshUsageStatus(threadId).catch(() => undefined);
            reconnectPassiveWatcher(threadId);
          },
        },
      );
      closeStream = close;
      activeStreamRef.current = { kind: "run", threadId, close: closeSynchronizedStream };
    },
    [
      beginThreadMessagesLoading,
      canUseBarrierSnapshot,
      clearSnapshotProtocolRetry,
      clearThreadMessagesLoadingState,
      clearThreadStatusPoll,
      clearQueuedPrompts,
      commitThreadStreamEvent,
      decideThreadStreamEvent,
      detachCurrentStream,
      finishThreadMessagesLoading,
      markStreamActivity,
      recoverThreadAfterReplayGap,
      recoverThreadAfterStreamLoss,
      reconnectPassiveWatcher,
      refreshUsageStatus,
      queryClient,
      syncThreadSnapshotDetail,
      threadStreamCursor,
    ],
  );

  const attachPassiveThreadStream = useCallback(
    (threadId: string) => {
      const current = activeStreamRef.current;
      if (current?.kind === "mirror" && current.threadId === threadId) {
        return;
      }
      detachCurrentStream();
      const streamGeneration = streamGenerationRef.current + 1;
      streamGenerationRef.current = streamGeneration;
      setConnection("connected");

      const afterSeq = threadStreamCursor.get(threadId)?.lastSeq;
      const close = streamThreadRun(threadId, afterSeq === undefined ? {} : { afterSeq }, {
        onEvent(event, metadata) {
          if (
            streamGeneration !== streamGenerationRef.current ||
            activeStreamRef.current?.threadId !== threadId
          ) {
            return;
          }
          markStreamActivity();
          const cursorDecision = decideThreadStreamEvent(threadId, metadata);
          if (cursorDecision && !cursorDecision.apply) {
            if (cursorDecision.reason === "runtime-mismatch") {
              reseedThreadStreamCursor(threadId);
            }
            return;
          }
          // A passive mirror is intentionally idle. Apply appended messages
          // and metadata, but do not run the turn-terminal lifecycle used by
          // Codex generations.
          const result = applyStreamEventToServerState(queryClient, event);
          if (result === "conflict" || result === "missing") {
            reseedThreadStreamCursor(threadId);
            return;
          }
          commitThreadStreamEvent(threadId, metadata);
        },
        onError() {
          if (streamGeneration !== streamGenerationRef.current) {
            return;
          }
          activeStreamRef.current?.close();
          activeStreamRef.current = undefined;
          recoverPassiveThreadStream(threadId, streamGeneration);
        },
        onClose() {
          if (streamGeneration !== streamGenerationRef.current) {
            return;
          }
          activeStreamRef.current = undefined;
          recoverPassiveThreadStream(threadId, streamGeneration);
        },
      });
      activeStreamRef.current = { kind: "mirror", threadId, close };
    },
    [
      commitThreadStreamEvent,
      decideThreadStreamEvent,
      detachCurrentStream,
      markStreamActivity,
      queryClient,
      recoverPassiveThreadStream,
      reseedThreadStreamCursor,
      threadStreamCursor,
    ],
  );

  useEffect(() => {
    if (!threadStreamReconnectRequest) {
      return;
    }
    clearThreadStreamReconnectRequest(threadStreamReconnectRequest.requestId);
    const reconnectThreadId = threadStreamReconnectRequest.threadId;
    const reconnectThread =
      activeThreadId === reconnectThreadId ? activeThread : threadsById[reconnectThreadId];
    const reconnectProvider =
      reconnectThread?.provider ?? providerFromThreadId(reconnectThreadId) ?? "codex";
    const reconnectMode = mobileThreadStreamMode(reconnectThread, {
      listSource: threadsQuery.data?.source,
      provider: reconnectProvider,
    });
    if (reconnectMode === "mirror") {
      attachPassiveThreadStream(reconnectThreadId);
      return;
    }
    if (reconnectMode === "run") {
      void attachRunningThreadStream(reconnectThreadId);
    }
  }, [
    activeThread,
    activeThreadId,
    attachPassiveThreadStream,
    attachRunningThreadStream,
    threadStreamReconnectRequest,
    threadsQuery.data?.source,
    threadsById,
  ]);

  useEffect(() => {
    if (!activeThreadId || activeThreadStreamMode !== "mirror" || connection !== "connected") {
      return undefined;
    }
    // "running" no longer blocks the mirror: hook-reported IDE activity marks
    // disk threads as running and those are exactly the ones worth mirroring
    // live. Only skip while this thread's own app-run stream is attached.
    if (
      activeStreamRef.current?.kind === "run" &&
      activeStreamRef.current.threadId === activeThreadId
    ) {
      return undefined;
    }

    attachPassiveThreadStream(activeThreadId);
    return () => {
      const current = activeStreamRef.current;
      if (current?.kind === "mirror" && current.threadId === activeThreadId) {
        detachCurrentStream();
      }
    };
  }, [
    activeThreadStreamMode,
    activeThreadId,
    attachPassiveThreadStream,
    connection,
    detachCurrentStream,
  ]);

  useEffect(() => {
    if (
      !activeThreadId ||
      activeThreadStreamMode !== "run" ||
      shouldWaitForStreamCapability ||
      snapshotProtocolPausedThreadsRef.current.has(activeThreadId) ||
      activeStreamRef.current ||
      threadStreamReconnectRequest
    ) {
      return;
    }

    requestThreadStreamReconnect(activeThreadId);
  }, [
    activeThreadStreamMode,
    activeThreadId,
    shouldWaitForStreamCapability,
    threadStreamReconnectRequest,
  ]);

  const retryThreadSnapshot = useCallback(
    (threadId: string) => {
      if (canUseBarrierSnapshot(threadId)) {
        clearSnapshotProtocolRetry(threadId);
        snapshotProtocolFailuresRef.current.delete(threadId);
        snapshotProtocolPausedThreadsRef.current.delete(threadId);
        threadStreamCursor.reset(threadId);
        requestThreadStreamReconnect(threadId);
        return;
      }
      void syncThreadSnapshot(threadId);
    },
    [canUseBarrierSnapshot, clearSnapshotProtocolRetry, syncThreadSnapshot, threadStreamCursor],
  );

  const loadWorkspaceChanges = useCallback(
    async (options: { staleTime?: number } = {}) => {
      setLoadingChanges(true);
      setWorkspaceChangesError(undefined);
      try {
        const changes = await fetchWorkspaceChangesState(queryClient, activeWorkspacePath, options);
        setWorkspaceChanges(changes);
        setConnection("connected");
      } catch (caught) {
        syncPairedSessionState();
        setWorkspaceChangesError(errorMessage(caught));
      } finally {
        setLoadingChanges(false);
      }
    },
    [activeWorkspacePath, queryClient, syncPairedSessionState],
  );

  useEffect(() => {
    setWorkspaceChanges(undefined);
    setWorkspaceChangesError(undefined);
  }, [activeWorkspacePath]);

  const showPagerPage = useCallback((page: number) => {
    setActivePagerPage(page);
    requestAnimationFrame(() => {
      pagerRef.current?.setPage(page);
    });
  }, []);

  const guardWorkspacePreviewAction = useCallback(async () => true, []);

  const openWorkspacePreview = useCallback(
    (request: WorkspacePreviewNavigationRequest) => {
      const parsedRequest = WorkspacePreviewNavigationRequestSchema.safeParse({
        ...request,
        workspacePath: request.workspacePath ?? activeWorkspacePath,
      });

      if (!parsedRequest.success) {
        Alert.alert("Unable to open preview", "This workspace preview request is invalid.");
        return;
      }

      const previewRequest = parsedRequest.data;
      const workspacePath = previewRequest.workspacePath ?? activeWorkspacePath;

      if (previewRequest.tab === "markdown") {
        const path = workspaceRelativeMarkdownPath(previewRequest.target.path, workspacePath);
        if (!path) {
          Alert.alert(
            "Unable to open Markdown",
            "This document is not inside the current workspace.",
          );
          return;
        }

        setMarkdownPreviewTarget({
          name: previewRequest.target.name,
          path,
          workspacePath,
        });
      }

      if (previewRequest.tab === "web" && previewRequest.target && activeThreadId) {
        setWebPreviewTargetsByThreadId((current) => ({
          ...current,
          [activeThreadId]: previewRequest.target,
        }));
      }

      dismissKeyboardForWorkspacePreview();
      addWorkspacePreviewTab(workspacePath, previewRequest.tab);
      hapticMediumImpact();
      if (usesWideLayout) {
        setWidePreviewVisible(true);
        setActivePagerPage(1);
      } else {
        requestAnimationFrame(() => {
          showPagerPage(1);
        });
      }
    },
    [activeThreadId, activeWorkspacePath, showPagerPage, usesWideLayout],
  );

  const openMarkdownAttachmentPreview = useCallback(
    (target: WorkspaceMarkdownPreviewTarget) => {
      openWorkspacePreview({
        protocol: WORKSPACE_PREVIEW_OPEN_PROTOCOL,
        tab: "markdown",
        target,
        workspacePath: activeWorkspacePath,
      });
    },
    [activeWorkspacePath, openWorkspacePreview],
  );

  const closeWorkspacePreview = useCallback(() => {
    hapticSelection();
    if (usesWideLayout) {
      setWidePreviewVisible(false);
      setActivePagerPage(0);
      return;
    }
    showPagerPage(0);
  }, [showPagerPage, usesWideLayout]);

  const checkoutBranch = useCallback(
    async (branch: string) => {
      if (!(await guardWorkspacePreviewAction())) {
        return;
      }

      await checkoutWorkspaceBranchMutation.mutateAsync({
        branch,
        workspacePath: activeWorkspacePath,
      });
      await loadWorkspaceChanges();
    },
    [
      activeWorkspacePath,
      checkoutWorkspaceBranchMutation,
      guardWorkspacePreviewAction,
      loadWorkspaceChanges,
    ],
  );

  async function commitPush() {
    if (!(await guardWorkspacePreviewAction())) {
      return;
    }

    const changes = await fetchWorkspaceChangesState(queryClient, activeWorkspacePath);
    setWorkspaceChanges(changes);
    await commitPushWorkspaceMutation.mutateAsync({
      message: commitMessageForWorkspaceChanges(changes),
      workspacePath: activeWorkspacePath,
    });
    hapticSuccess();
    await loadWorkspaceChanges();
  }

  async function createPullRequest() {
    if (!(await guardWorkspacePreviewAction())) {
      return;
    }

    await sendPrompt(
      [
        "$github:yeet",
        "",
        "Create a draft pull request for the current workspace changes.",
        "Use the repository PR conventions, include the relevant context from this thread, and refresh the workspace diff before writing the PR description.",
      ].join("\n"),
    );
  }

  useEffect(() => {
    setServerUrl(getCodexRelayServerUrl());
    syncPairedSessionState();
    void refresh();
    return () => {
      clearThreadStatusPoll();
      detachCurrentStream();
      isModernScannerOpenRef.current = false;
      void CameraView.dismissScanner().catch(() => undefined);
    };
  }, [clearThreadStatusPoll, detachCurrentStream, refresh, syncPairedSessionState]);

  useFocusEffect(
    useCallback(() => {
      screenFocusedRef.current = true;
      void threadPresenceHeartbeatRef.current?.pulse();
      void refresh();
      return () => {
        screenFocusedRef.current = false;
        void threadPresenceHeartbeatRef.current?.pulse();
        detachCurrentStream();
      };
    }, [detachCurrentStream, refresh]),
  );

  useEffect(() => {
    let previousAppState = AppState.currentState;
    const appStateListener = AppState.addEventListener("change", (nextAppState) => {
      const wasInactive = previousAppState !== "active";
      previousAppState = nextAppState;
      void threadPresenceHeartbeatRef.current?.pulse();

      if (nextAppState === "active") {
        if (wasInactive) {
          detachCurrentStream();
          void refresh();
        }
        return;
      }

      detachCurrentStream();
    });

    return () => appStateListener.remove();
  }, [detachCurrentStream, refresh]);

  useEffect(() => {
    if (!activeThreadId || !isRunning || connection !== "connected") {
      return undefined;
    }

    const watchdog = setInterval(() => {
      const lastActivityAt = lastStreamActivityAtRef.current;
      if (lastActivityAt && Date.now() - lastActivityAt < STREAM_STALL_RECONNECT_MS) {
        return;
      }

      if (canUseBarrierSnapshot(activeThreadId)) {
        detachCurrentStream();
        threadStreamCursor.reset(activeThreadId);
        requestThreadStreamReconnect(activeThreadId);
        return;
      }
      void syncThreadSnapshot(activeThreadId).then((state) => {
        if (state === "running" && chatStore$.activeThreadId.peek() === activeThreadId) {
          detachCurrentStream();
          requestThreadStreamReconnect(activeThreadId);
        }
      });
    }, STREAM_WATCHDOG_INTERVAL_MS);

    return () => clearInterval(watchdog);
  }, [
    activeThreadId,
    canUseBarrierSnapshot,
    connection,
    detachCurrentStream,
    isRunning,
    syncThreadSnapshot,
    threadStreamCursor,
  ]);

  useEffect(() => {
    if (connection !== "offline" || !hasPairedSession) {
      return undefined;
    }

    const retry = setTimeout(() => {
      void refresh();
    }, CONNECTION_RETRY_MS);
    return () => clearTimeout(retry);
  }, [connection, hasPairedSession, refresh]);

  useEffect(() => {
    if (connection !== "connected" || isRunning) {
      return undefined;
    }

    const healthCheck = setInterval(() => {
      void keepConnectionIfSessionIsValid("Agent Relay connection lost.");
    }, CONNECTION_HEALTH_CHECK_MS);
    return () => clearInterval(healthCheck);
  }, [connection, isRunning, keepConnectionIfSessionIsValid]);

  async function openScanner() {
    if (!cameraPermission?.granted) {
      const permission = await requestCameraPermission();
      if (!permission.granted) {
        setScannerMessage("Camera access is off. Allow camera access to scan the connection QR.");
        setScannerOpen(true);
        return;
      }
    }

    setHandlingScan(false);
    isHandlingScanRef.current = false;
    setScannerMessage("Point the camera at the connection QR.");

    if (CameraView.isModernBarcodeScannerAvailable) {
      isModernScannerOpenRef.current = true;
      try {
        await CameraView.launchScanner({
          barcodeTypes: ["qr"],
          isHighlightingEnabled: true,
        });
        return;
      } catch (caught) {
        isModernScannerOpenRef.current = false;
        if (isBarcodeScannerCancellation(caught)) {
          return;
        }
      }
    }

    setScannerOpen(true);
  }

  async function retryCameraPermission() {
    const permission = await requestCameraPermission();
    setScannerMessage(
      permission.granted
        ? "Point the camera at the connection QR."
        : "Camera access is off. Allow camera access to scan the connection QR.",
    );
  }

  const handlePairingLink = useCallback(
    async (url: string | null) => {
      const pairingUrl = url?.trim();
      if (
        !pairingUrl?.startsWith("codex-relay://pair") ||
        pairingUrl === lastHandledPairingUrl ||
        isHandlingPairingLink
      ) {
        return;
      }

      isHandlingPairingLink = true;
      setPastePairing(true);
      setPasteApprovalCode(undefined);
      setPasteApprovalServerUrl(undefined);
      try {
        const pairing = await pairWithQrPayload(pairingUrl, {
          onApprovalCode(approvalCode, serverUrl) {
            setPasteApprovalCode(approvalCode);
            setPasteApprovalServerUrl(serverUrl);
            setPastePairOpen(true);
          },
        });
        setServerUrl(pairing.serverUrl);
        clearServerState(queryClient);
        syncPairedSessionState();
        setPastePairOpen(false);
        lastHandledPairingUrl = pairingUrl;
        setPasteApprovalCode(undefined);
        setPasteApprovalServerUrl(undefined);
        hapticSuccess();
        await refresh();
      } catch {
        Alert.alert("Pairing failed", pairingFailureAlertMessage);
      } finally {
        isHandlingPairingLink = false;
        setPastePairing(false);
      }
    },
    [queryClient, refresh, syncPairedSessionState],
  );

  useEffect(() => {
    let isMounted = true;
    if (initialPairingUrl) {
      void handlePairingLink(initialPairingUrl);
    }
    void Linking.getInitialURL().then((url) => {
      if (isMounted) {
        void handlePairingLink(url);
      }
    });
    const unsubscribe = subscribeToPairingLinks(handlePairingLink);

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, [handlePairingLink, initialPairingUrl]);

  const closeScannerSurface = useCallback(async () => {
    const wasModernScannerOpen = isModernScannerOpenRef.current;
    isModernScannerOpenRef.current = false;
    setScannerOpen(false);
    if (wasModernScannerOpen) {
      await CameraView.dismissScanner().catch(() => undefined);
    }
  }, []);

  const presentScannedPairingApproval = useCallback(
    async (scanPairingGeneration: number, approvalCode: string, serverUrl: string) => {
      setPasteApprovalCode(approvalCode);
      setPasteApprovalServerUrl(serverUrl);
      setScannerMessage(approvalMessage(approvalCode, serverUrl));
      await closeScannerSurface();
      await delay(SCANNER_TO_APPROVAL_SHEET_DELAY_MS);
      if (scanPairingGenerationRef.current === scanPairingGeneration && isHandlingScanRef.current) {
        setPastePairOpen(true);
      }
    },
    [closeScannerSurface],
  );

  const handleScanPayload = useCallback(
    async (payload: unknown) => {
      if (isHandlingScanRef.current) {
        return;
      }

      const scanPairingGeneration = scanPairingGenerationRef.current + 1;
      scanPairingGenerationRef.current = scanPairingGeneration;
      isHandlingScanRef.current = true;
      setHandlingScan(true);
      setPasteApprovalCode(undefined);
      setPasteApprovalServerUrl(undefined);
      setScannerMessage("QR detected. Pairing...");
      await closeScannerSurface();
      setPastePairOpen(true);
      try {
        const pairing = await pairWithQrPayload(payload, {
          onApprovalCode(approvalCode, serverUrl) {
            void presentScannedPairingApproval(scanPairingGeneration, approvalCode, serverUrl);
          },
        });
        scanPairingGenerationRef.current += 1;
        isHandlingScanRef.current = false;
        setHandlingScan(false);
        setServerUrl(pairing.serverUrl);
        clearServerState(queryClient);
        syncPairedSessionState();
        setPastePairOpen(false);
        setPasteApprovalCode(undefined);
        setPasteApprovalServerUrl(undefined);
        await closeScannerSurface();
        hapticSuccess();
        await refresh();
      } catch (caught) {
        scanPairingGenerationRef.current += 1;
        await closeScannerSurface();
        isHandlingScanRef.current = false;
        setHandlingScan(false);
        setPastePairOpen(false);
        setPasteApprovalCode(undefined);
        setPasteApprovalServerUrl(undefined);
        const isInvalidPairingQr = isPairingQrPayloadError(caught);
        setScannerMessage(scannerPairingFailureMessage(caught));
        Alert.alert(
          isInvalidPairingQr ? "Invalid QR code" : "Pairing failed",
          isInvalidPairingQr ? invalidPairingQrAlertMessage : pairingFailureAlertMessage,
        );
      }
    },
    [
      closeScannerSurface,
      presentScannedPairingApproval,
      queryClient,
      refresh,
      syncPairedSessionState,
    ],
  );

  function handleBarcodeScanned(result: BarcodeScanningResult | ScanningResult) {
    void handleScanPayload(readScannedPayload(result));
  }

  useEffect(() => {
    const barcodeScanListener = CameraView.onModernBarcodeScanned((result) => {
      if (!isModernScannerOpenRef.current) {
        return;
      }

      void handleScanPayload(readScannedPayload(result));
    });

    return () => barcodeScanListener.remove();
  }, [handleScanPayload]);

  async function sendPrompt(
    promptOverride?: string,
    collaborationModeOverride?: ThreadCollaborationMode,
  ) {
    if (liveSyncSendBlocked) {
      hapticWarning();
      Alert.alert(
        `${liveSync.label} task`,
        liveSync.blockReason ?? "This task cannot accept a new turn right now.",
      );
      return;
    }
    const isDraftPrompt = promptOverride === undefined;
    const composerThreadId = chatStore$.activeThreadId.peek();
    const draft = getComposerDraft(composerThreadId);
    const attachments = getComposerAttachments(composerThreadId);
    const selectedSkills = getComposerSkills(composerThreadId);
    const pendingAttachments = isDraftPrompt ? attachments : [];
    const pendingSkills = isDraftPrompt ? selectedSkills : [];
    const rawTextPrompt = (promptOverride ?? draft).trim();
    const textPrompt = rawTextPrompt;
    const requestCollaborationMode =
      collaborationModeOverride ?? getCollaborationMode(composerThreadId);
    if (!textPrompt && pendingAttachments.length === 0 && pendingSkills.length === 0) {
      return;
    }

    const fallbackPrompt =
      pendingAttachments.length > 0
        ? "Please use the attached image(s) as context."
        : "Use the selected skill.";
    const requestAttachments = promptAttachmentsForRequest(pendingAttachments);
    const requestSkills = promptSkillsForRequestFromPrompt(textPrompt, pendingSkills, skills);
    const prompt = promptMarkdownWithSkills(textPrompt || fallbackPrompt, requestSkills);
    const activeBehavior = getActiveTurnBehavior();
    const clientUserMessageId = createClientUserMessageId();
    const runPreferences = currentRuntimePreferences();
    if (isDraftPrompt) {
      clearComposerDraft(composerThreadId);
    }

    const shouldSubmitRunningInput = isRunning && activeThread?.state === "running";
    if (shouldSubmitRunningInput) {
      if (!isDraftPrompt || !activeThreadId) {
        return;
      }

      Keyboard.dismiss();
      hapticLightImpact();

      try {
        const response = await submitThreadInputMutation.mutateAsync({
          threadId: activeThreadId,
          body: {
            activeBehavior,
            attachments: requestAttachments,
            clientUserMessageId,
            prompt,
            skills: requestSkills,
            model: runPreferences.model,
            serviceTier: runPreferences.serviceTier,
            reasoningEffort: runPreferences.reasoningEffort,
            runtimeMode: runPreferences.runtimeMode,
            collaborationMode: requestCollaborationMode,
          },
        });
        if (response.acceptedAs === "read_only") {
          setComposerDraft(textPrompt, composerThreadId);
          setComposerAttachments(pendingAttachments, composerThreadId);
          setComposerSkills(pendingSkills, composerThreadId);
          hapticWarning();
          Alert.alert(
            "Desktop task is read-only",
            "Verify Desktop Sync Canary on the Mac before sending from mobile.",
          );
          setConnection("connected");
          return;
        }
        const current =
          queryClient.getQueryData<Awaited<ReturnType<typeof serverStateQueryFns.queuedInputs>>>(
            serverStateKeys.queuedInputs(activeThreadId),
          )?.inputs ?? [];
        if (response.acceptedAs === "queued") {
          const next = [
            ...current,
            response.input ?? {
              attachments: requestAttachments,
              id: `${Date.now()}`,
              prompt,
              skills: requestSkills,
            },
          ];
          const extra = next.length - response.queueLength;
          const visibleQueue = extra > 0 ? next.slice(extra) : next;
          setQueuedInputsState(queryClient, activeThreadId, visibleQueue, response.queueLength);
        } else {
          setQueuedInputsState(queryClient, activeThreadId, current, response.queueLength);
        }
        setConnection("connected");
        if (!activeStreamRef.current && activeThreadStreamMode) {
          requestThreadStreamReconnect(activeThreadId);
        }
      } catch (caught) {
        syncPairedSessionState();
        setComposerDraft(textPrompt, composerThreadId);
        setComposerAttachments(pendingAttachments, composerThreadId);
        setComposerSkills(pendingSkills, composerThreadId);
        setConnection("offline", errorMessage(caught));
      }
      return;
    }

    await startPromptRun({
      attachments: requestAttachments,
      activeBehavior,
      clientUserMessageId,
      collaborationMode: requestCollaborationMode,
      prompt,
      restoreDraftOnFailure: isDraftPrompt,
      restoreAttachments: pendingAttachments,
      restoreSkills: pendingSkills,
      restoreText: textPrompt,
      skills: requestSkills,
      threadId: composerThreadId,
    });
  }

  async function startPromptRun(input: {
    activeBehavior: "queue" | "steer";
    attachments: ApiPromptAttachment[];
    clientUserMessageId: string;
    collaborationMode: ThreadCollaborationMode;
    prompt: string;
    restoreAttachments?: LocalPromptAttachment[];
    restoreDraftOnFailure?: boolean;
    restoreSkills?: AgentSkill[];
    restoreText?: string;
    skills: ApiPromptSkill[];
    threadId?: string;
  }) {
    const runPreferences = currentRuntimePreferences();
    const queuedThreadId = input.threadId ?? chatStore$.activeThreadId.peek();
    setThreadRunningState(queryClient, queuedThreadId, true);
    let threadId = input.threadId;
    clearQueuedPrompts(queuedThreadId);
    if (queuedThreadId) {
      setQueuedInputsState(queryClient, queuedThreadId, []);
    }
    setConnection("connected");
    clearThreadStatusPoll();
    hapticLightImpact();
    Keyboard.dismiss();

    try {
      if (!threadId) {
        const response = await createThreadMutation.mutateAsync({
          title: titleFromPrompt(input.prompt),
          collaborationMode: input.collaborationMode,
          workspacePath: activeWorkspacePath,
        });
        moveNewThreadCollaborationMode(response.thread.id, input.collaborationMode);
        setThreadDetailState(queryClient, response.thread, response.messages);
        setThreadRunningState(queryClient, response.thread.id, true);
        setActiveThread(response.thread.id);
        threadId = response.thread.id;
      }

      const runThreadId = threadId;
      setThreadCollaborationMode(runThreadId, input.collaborationMode);
      detachCurrentStream();
      const streamGeneration = streamGenerationRef.current + 1;
      streamGenerationRef.current = streamGeneration;
      let receivedStreamEvent = false;
      let recoveringReplayGap = false;
      let sawTerminalStreamEvent = false;
      markStreamActivity();
      const restorePrompt = () => {
        if (!input.restoreDraftOnFailure) {
          return;
        }
        setComposerDraft(input.restoreText ?? input.prompt, runThreadId);
        setComposerAttachments(input.restoreAttachments ?? [], runThreadId);
        setComposerSkills(input.restoreSkills ?? [], runThreadId);
      };
      const afterSeq = threadStreamCursor.get(runThreadId)?.lastSeq;
      const closeRunStream = streamThreadRun(
        runThreadId,
        {
          activeBehavior: input.activeBehavior,
          ...(afterSeq === undefined ? {} : { afterSeq }),
          attachments: input.attachments,
          clientUserMessageId: input.clientUserMessageId,
          prompt: input.prompt,
          skills: input.skills,
          model: runPreferences.model,
          serviceTier: runPreferences.serviceTier,
          reasoningEffort: runPreferences.reasoningEffort,
          runtimeMode: runPreferences.runtimeMode,
          collaborationMode: input.collaborationMode,
        },
        {
          onEvent(event, metadata) {
            if (streamGeneration !== streamGenerationRef.current) {
              return;
            }
            markStreamActivity();
            receivedStreamEvent = true;
            const cursorDecision = decideThreadStreamEvent(runThreadId, metadata);
            if (cursorDecision && !cursorDecision.apply) {
              if (cursorDecision.reason === "runtime-mismatch") {
                reseedThreadStreamCursor(runThreadId);
              }
              return;
            }
            if (event.type === "thread.state.changed" && event.thread.state === "running") {
              markQueuedPromptStarted(runThreadId, event.thread.lastPrompt);
            }
            let eventApplied = false;
            handleThreadRunStreamEvent(event, {
              fallbackThreadId: runThreadId,
              applyEvent: (streamEvent) => {
                const result = applyStreamEventToServerState(queryClient, streamEvent);
                if (result === "conflict" || result === "missing") {
                  recoveringReplayGap = true;
                  activeStreamRef.current?.close();
                  activeStreamRef.current = undefined;
                  void recoverThreadAfterReplayGap(runThreadId);
                  return;
                }
                eventApplied = true;
              },
              onPreviewTarget(previewThreadId, target) {
                setWebPreviewTargetsByThreadId((current) => ({
                  ...current,
                  [previewThreadId]: target,
                }));
              },
              onReplayGap(replayThreadId) {
                recoveringReplayGap = true;
                activeStreamRef.current?.close();
                activeStreamRef.current = undefined;
                void recoverThreadAfterReplayGap(replayThreadId);
              },
              onTerminal(terminalThreadId, terminalEvent) {
                sawTerminalStreamEvent = true;
                completeThreadRunSession({
                  threadId: terminalThreadId,
                  clearQueuedPrompts,
                  onSuccessfulCompletion: recordSuccessfulAiConversationForReviewPrompt,
                  setQueuedInputs: (queuedThreadId, inputs) =>
                    setQueuedInputsState(queryClient, queuedThreadId, inputs),
                  setRunning: (isRunning) =>
                    setThreadRunningState(queryClient, terminalThreadId, isRunning),
                  terminalEvent,
                  refreshUsageStatus,
                });
              },
            });
            if (eventApplied) {
              commitThreadStreamEvent(runThreadId, metadata);
            }
          },
          onError(caught) {
            if (streamGeneration !== streamGenerationRef.current) {
              return;
            }
            if (recoveringReplayGap) {
              return;
            }
            activeStreamRef.current?.close();
            activeStreamRef.current = undefined;
            if (receivedStreamEvent) {
              clearQueuedPrompts(runThreadId);
              setQueuedInputsState(queryClient, runThreadId, []);
              void recoverThreadAfterStreamLoss(runThreadId, caught.message);
              return;
            }
            void recoverPromptRunAfterEarlyStreamLoss(runThreadId, caught.message, restorePrompt);
          },
          onClose() {
            if (streamGeneration !== streamGenerationRef.current) {
              return;
            }
            activeStreamRef.current = undefined;
            if (recoveringReplayGap) {
              return;
            }
            if (!receivedStreamEvent) {
              void recoverPromptRunAfterEarlyStreamLoss(
                runThreadId,
                "Agent Relay stream closed before the request started.",
                restorePrompt,
              );
              return;
            }
            if (!sawTerminalStreamEvent) {
              clearQueuedPrompts(runThreadId);
              setQueuedInputsState(queryClient, runThreadId, []);
              void recoverThreadAfterStreamLoss(
                runThreadId,
                "Agent Relay stream closed before the request completed.",
              );
              return;
            }
            void refreshUsageStatus(runThreadId).catch(() => undefined);
          },
        },
      );
      activeStreamRef.current = { kind: "run", threadId: runThreadId, close: closeRunStream };
    } catch (caught) {
      syncPairedSessionState();
      if (input.restoreDraftOnFailure) {
        setComposerDraft(input.restoreText ?? input.prompt, threadId);
        setComposerAttachments(input.restoreAttachments ?? [], threadId);
        setComposerSkills(input.restoreSkills ?? [], threadId);
      }
      setConnection("offline", errorMessage(caught));
      setThreadRunningState(queryClient, threadId, false);
      clearQueuedPrompts(input.threadId);
    }
  }

  function implementPlan() {
    if (isRunning) {
      return;
    }

    changeCollaborationMode("default");
    void sendPrompt("Implement plan", "default");
  }

  function addPlanContext(context: string) {
    if (isRunning) {
      return;
    }

    changeCollaborationMode("plan");
    void sendPrompt(context, "plan");
  }

  async function submitInputRequest(request: PendingInputRequest, answers: string[]) {
    hapticLightImpact();
    try {
      await resolveApproval(request.id, {
        answers,
        decision: "approve",
      });
      removePendingInputRequestState(queryClient, request.threadId, request.id);
      setConnection("connected");
      if (!activeStreamRef.current && chatStore$.activeThreadId.peek() === request.threadId) {
        requestThreadStreamReconnect(request.threadId);
      }
    } catch (caught) {
      syncPairedSessionState();
      setConnection("offline", errorMessage(caught));
    }
  }

  async function ignoreInputRequest(request: PendingInputRequest) {
    hapticSelection();
    try {
      await resolveApproval(request.id, {
        decision: "cancel",
      });
      removePendingInputRequestState(queryClient, request.threadId, request.id);
      setConnection("connected");
      if (!activeStreamRef.current && chatStore$.activeThreadId.peek() === request.threadId) {
        requestThreadStreamReconnect(request.threadId);
      }
    } catch (caught) {
      syncPairedSessionState();
      setConnection("offline", errorMessage(caught));
    }
  }

  async function attachImagesFromGallery() {
    if (isAttachingImagesRef.current) {
      return;
    }

    const composerThreadId = activeThreadId;
    isAttachingImagesRef.current = true;
    setAttachingImages(true);
    try {
      const attachments = getComposerAttachments(composerThreadId);
      const imageCount = attachments.filter((attachment) => attachment.type !== "document").length;
      const remainingSlots = Math.min(
        MAX_IMAGE_ATTACHMENTS - imageCount,
        MAX_PROMPT_ATTACHMENTS - attachments.length,
      );
      if (remainingSlots <= 0) {
        Alert.alert(
          "Image limit reached",
          `Attach up to ${MAX_IMAGE_ATTACHMENTS} images at a time.`,
        );
        return;
      }

      await ImagePicker.requestMediaLibraryPermissionsAsync();

      const result = await ImagePicker.launchImageLibraryAsync({
        allowsMultipleSelection: true,
        mediaTypes: ["images"],
        preferredAssetRepresentationMode:
          ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
        quality: 0.72,
        selectionLimit: remainingSlots,
        shouldDownloadFromNetwork: true,
      });

      if (result.canceled) {
        return;
      }

      let acceptedPayloadBytes = 0;
      let skippedImages = 0;
      const selectedAssets = result.assets.flatMap((asset) => {
        const payloadBytes = asset.fileSize ?? 0;
        if (acceptedPayloadBytes + payloadBytes > MAX_ATTACHMENT_PAYLOAD_BYTES) {
          skippedImages += 1;
          return [];
        }

        acceptedPayloadBytes += payloadBytes;
        return [asset];
      });

      if (selectedAssets.length === 0) {
        Alert.alert("Image attach failed", "Could not read the selected image.");
        return;
      }

      const uploaded = await uploadImageAttachments(
        selectedAssets.map((asset, index) => ({
          mimeType: asset.mimeType ?? "image/jpeg",
          name: asset.fileName ?? `image-${index + 1}.jpg`,
          uri: asset.uri,
        })),
      );

      const nextAttachments = uploaded.attachments.flatMap((attachment, index) => {
        const asset = selectedAssets[index];
        if (!asset) {
          skippedImages += 1;
          return [];
        }
        const mimeType = asset.mimeType ?? "image/jpeg";
        return {
          id: `${Date.now()}-${index}-${asset.assetId ?? asset.uri}`,
          mimeType: attachment.mimeType ?? mimeType,
          name: attachment.name ?? asset.fileName ?? undefined,
          path: attachment.path,
          type: "image" as const,
          uri: asset.uri,
          url: attachment.url,
        };
      });

      if (nextAttachments.length === 0) {
        Alert.alert("Image attach failed", "Could not read the selected image.");
        return;
      }

      appendComposerAttachments(nextAttachments, composerThreadId);
      if (skippedImages > 0) {
        Alert.alert(
          "Some images were skipped",
          "Choose fewer or smaller images so the chat stays stable.",
        );
      }
    } catch (caught) {
      Alert.alert("Image attach failed", errorMessage(caught));
    } finally {
      isAttachingImagesRef.current = false;
      setAttachingImages(false);
    }
  }

  async function attachWebPreviewScreenshot(capture: WebPreviewScreenshotCapture) {
    if (isAttachingImagesRef.current) {
      throw new Error("Another image attachment is still uploading.");
    }

    const composerThreadId = activeThreadId;
    const capacity = webPreviewScreenshotCapacity(getComposerAttachments(composerThreadId), {
      maxImages: MAX_IMAGE_ATTACHMENTS,
      maxTotal: MAX_PROMPT_ATTACHMENTS,
    });
    if (!capacity.ok) {
      throw new Error(capacity.message);
    }

    isAttachingImagesRef.current = true;
    setAttachingImages(true);
    try {
      const capturedAt = new Date();
      const name = webPreviewScreenshotName(capture.sourceUrl, capturedAt);
      const uploaded = await uploadImageAttachments([
        { mimeType: "image/png", name, uri: capture.uri },
      ]);
      const uploadedAttachment = uploaded.attachments[0];
      if (!uploadedAttachment) {
        throw new Error("Screenshot upload returned no attachment.");
      }
      const remainingCapacity = webPreviewScreenshotCapacity(
        getComposerAttachments(composerThreadId),
        {
          maxImages: MAX_IMAGE_ATTACHMENTS,
          maxTotal: MAX_PROMPT_ATTACHMENTS,
        },
      );
      if (!remainingCapacity.ok) {
        throw new Error(remainingCapacity.message);
      }

      const attachment = webPreviewScreenshotAttachment({
        capture,
        capturedAt,
        id: `web-preview-${Date.now()}-${uploadedAttachment.path}`,
        upload: uploadedAttachment,
      });
      appendComposerAttachments([attachment], composerThreadId);
      return { name: attachment.name };
    } finally {
      isAttachingImagesRef.current = false;
      setAttachingImages(false);
    }
  }

  async function attachFilesFromDevice() {
    if (isAttachingFilesRef.current) {
      return;
    }

    const composerThreadId = activeThreadId;
    isAttachingFilesRef.current = true;
    setAttachingFiles(true);
    try {
      const attachments = getComposerAttachments(composerThreadId);
      const remainingSlots = MAX_PROMPT_ATTACHMENTS - attachments.length;
      if (remainingSlots <= 0) {
        Alert.alert(
          "Attachment limit reached",
          `Attach up to ${MAX_PROMPT_ATTACHMENTS} items at a time.`,
        );
        return;
      }

      const result = await DocumentPicker.getDocumentAsync({
        copyToCacheDirectory: true,
        multiple: true,
        type: "*/*",
      });
      if (result.canceled) {
        return;
      }

      let acceptedPayloadBytes = 0;
      let skippedFiles = 0;
      const selectedAssets: typeof result.assets = [];
      for (const asset of result.assets) {
        const payloadBytes = asset.size ?? 0;
        if (
          selectedAssets.length >= remainingSlots ||
          asset.mimeType?.startsWith("image/") ||
          acceptedPayloadBytes + payloadBytes > MAX_ATTACHMENT_PAYLOAD_BYTES
        ) {
          skippedFiles += 1;
          continue;
        }
        acceptedPayloadBytes += payloadBytes;
        selectedAssets.push(asset);
      }

      if (selectedAssets.length === 0) {
        Alert.alert(
          "File attach failed",
          "Choose a non-image file smaller than 8 MB, or use Photos for images.",
        );
        return;
      }

      const uploaded = await uploadFileAttachments(
        selectedAssets.map((asset) => ({
          mimeType: asset.mimeType ?? undefined,
          name: asset.name,
          uri: asset.uri,
        })),
      );
      const nextAttachments = uploaded.attachments.flatMap((attachment, index) => {
        const asset = selectedAssets[index];
        if (!asset) {
          skippedFiles += 1;
          return [];
        }
        return {
          id: `${Date.now()}-${index}-${asset.uri}`,
          mimeType: attachment.mimeType ?? asset.mimeType ?? undefined,
          name: attachment.name ?? asset.name,
          path: attachment.path,
          type: "document" as const,
          uri: asset.uri,
        };
      });
      appendComposerAttachments(nextAttachments, composerThreadId);
      if (skippedFiles > 0) {
        Alert.alert(
          "Some files were skipped",
          "Attach up to six items totaling 8 MB; add images through Photos.",
        );
      }
    } catch (caught) {
      Alert.alert("File attach failed", errorMessage(caught));
    } finally {
      isAttachingFilesRef.current = false;
      setAttachingFiles(false);
    }
  }

  async function removeQueuedPrompt(item: QueuedComposerPrompt) {
    if (!activeThreadId) {
      return;
    }
    try {
      await removeQueuedThreadInputMutation.mutateAsync({
        inputId: item.id,
        threadId: activeThreadId,
      });
      removeQueuedPromptFromState(item);
    } catch (caught) {
      syncPairedSessionState();
      setConnection("offline", errorMessage(caught));
    }
  }

  async function restoreQueuedPrompt(item: QueuedComposerPrompt) {
    if (!activeThreadId) {
      return;
    }
    try {
      await removeQueuedThreadInputMutation.mutateAsync({
        inputId: item.id,
        threadId: activeThreadId,
      });
      removeQueuedPromptFromState(item);
      const draft = getComposerDraft(activeThreadId);
      setComposerDraft(
        draft.trim() ? `${draft.trim()}\n${item.prompt}` : item.prompt,
        activeThreadId,
      );
      if (item.attachments.length > 0) {
        setComposerAttachments(
          [
            ...getComposerAttachments(activeThreadId),
            ...item.attachments.map(localAttachmentFromPromptAttachment),
          ],
          activeThreadId,
        );
      }
      if (item.skills.length > 0) {
        setComposerSkills(
          mergeAgentSkills(
            getComposerSkills(activeThreadId),
            agentSkillsFromPromptSkills(item.skills, skillsQuery.data?.skills ?? []),
          ),
          activeThreadId,
        );
      }
    } catch (caught) {
      syncPairedSessionState();
      setConnection("offline", errorMessage(caught));
    }
  }

  async function steerQueuedPrompt(item: QueuedComposerPrompt) {
    if (!activeThreadId) {
      return;
    }
    try {
      await steerQueuedThreadInputMutation.mutateAsync({
        inputId: item.id,
        threadId: activeThreadId,
      });
      setConnection("connected");
      hapticMediumImpact();
    } catch (caught) {
      syncPairedSessionState();
      setConnection("offline", errorMessage(caught));
    }
  }

  function stopRun() {
    clearThreadStatusPoll();
    detachCurrentStream();
    if (activeThreadId) {
      interruptThreadRun(activeThreadId).catch(() => undefined);
    }
    setThreadRunningState(queryClient, activeThreadId, false);
    clearQueuedPrompts();
    if (activeThreadId) {
      setQueuedInputsState(queryClient, activeThreadId, []);
    }
    hapticWarning();
  }

  function saveThreadGoalObjective(objective: string, tokenBudget: number | null) {
    if (!activeThreadId) {
      return;
    }
    updateThreadGoalMutation.mutate({ threadId: activeThreadId, objective, tokenBudget });
    hapticSelection();
  }

  function toggleThreadGoalPause() {
    if (!activeThreadId || !activeThread?.goal) {
      return;
    }
    updateThreadGoalMutation.mutate({
      threadId: activeThreadId,
      status: activeThread.goal.status === "paused" ? "active" : "paused",
    });
    hapticMediumImpact();
  }

  function clearThreadGoal() {
    if (!activeThreadId) {
      return;
    }
    clearThreadGoalMutation.mutate({ threadId: activeThreadId });
    hapticWarning();
  }

  async function createNewThread() {
    if (isRunning) {
      return;
    }

    const newThreadCollaborationMode = collaborationMode;
    try {
      const response = await createThreadMutation.mutateAsync({
        title: "New chat",
        collaborationMode: newThreadCollaborationMode,
        workspacePath: activeWorkspacePath,
      });
      setThreadCollaborationMode(response.thread.id, newThreadCollaborationMode);
      setThreadDetailState(queryClient, response.thread, response.messages);
      setActiveThread(response.thread.id);
      clearQueuedPrompts();
      setQueuedInputsState(queryClient, response.thread.id, []);
      setConnection("connected");
      hapticSuccess();
    } catch (caught) {
      syncPairedSessionState();
      setConnection("offline", errorMessage(caught));
    }
  }

  function currentRuntimePreferences(): RuntimePreferences {
    if (activeProvider !== "codex") {
      return {
        runtimeMode: "default",
        model:
          providerModelByThreadId[composerThreadKey(activeThreadId)] ??
          activeThread?.model ??
          activeModels.find((model) => model.isDefault)?.model,
      };
    }
    const thread = activeThread;
    const targetWorkspacePath = thread?.cwd ?? workspacePath;
    const stagedPreferences = runtimePreferencesCoordinator.current(targetWorkspacePath ?? "");
    if (stagedPreferences) {
      return runtimePreferencesWithAvailableServiceTier(stagedPreferences);
    }
    const cachedStatus =
      queryClient.getQueryData<Awaited<ReturnType<typeof serverStateQueryFns.status>>>(
        serverStateKeys.status(),
      ) ?? statusQuery.data;
    const cachedWorkspacePreferences = workspacePreferencesForPath(
      targetWorkspacePath,
      cachedStatus,
    );
    const optimisticWorkspacePreferences = targetWorkspacePath
      ? optimisticRuntimePreferencesByWorkspacePath[targetWorkspacePath]
      : optimisticRuntimePreferences;
    return runtimePreferencesWithAvailableServiceTier(
      runtimePreferencesForThread(
        thread,
        runtimePreferencesForWorkspace(
          optimisticWorkspacePreferences ?? cachedWorkspacePreferences,
          cachedStatus?.preferences ?? { runtimeMode: "default" },
        ),
      ),
    );
  }

  function reasoningEffortForModel(
    modelId: string | undefined,
    preferredReasoningEffort: ReasoningEffort | undefined,
  ) {
    return resolveReasoningEffortForModel(
      models.find((candidate) => candidate.model === modelId),
      preferredReasoningEffort,
    );
  }

  function serviceTierForModel(
    modelId: string | undefined,
    preferredServiceTier: string | undefined,
  ) {
    const model = models.find((candidate) => candidate.model === modelId);
    if (!model?.serviceTiers.some((tier) => tier.id === preferredServiceTier)) {
      return undefined;
    }
    return preferredServiceTier;
  }

  function runtimePreferencesWithAvailableServiceTier(preferences: RuntimePreferences) {
    return normalizeRuntimePreferencesForModels(models, preferences);
  }

  function commitRuntimePreferences(preferences: RuntimePreferences) {
    const targetWorkspacePath = activeWorkspacePath ?? workspacePath;
    if (targetWorkspacePath) {
      setOptimisticRuntimePreferencesByWorkspacePath((current) => ({
        ...current,
        [targetWorkspacePath]: preferences,
      }));
    } else {
      setOptimisticRuntimePreferences(preferences);
    }
    const scopeKey = targetWorkspacePath ?? "";
    const stage = runtimePreferencesCoordinator.stage(scopeKey, preferences);
    updateRuntimePreferencesMutation.mutate({
      body: {
        model: preferences.model ?? null,
        serviceTier: preferences.serviceTier ?? null,
        reasoningEffort: preferences.reasoningEffort ?? null,
        runtimeMode: preferences.runtimeMode,
        ...(targetWorkspacePath ? { workspacePath: targetWorkspacePath } : {}),
      },
      stage,
    });
  }

  function changeRuntimeMode(nextRuntimeMode: RuntimeMode) {
    const currentPreferences = currentRuntimePreferences();
    commitRuntimePreferences({
      ...currentPreferences,
      runtimeMode: nextRuntimeMode,
    });
  }

  function changeSelectedModel(model: string, reasoningEffort?: ReasoningEffort) {
    if (activeProvider !== "codex") {
      const key = composerThreadKey(activeThreadId);
      setProviderModelByThreadId((current) => ({ ...current, [key]: model }));
      return;
    }
    const currentPreferences = currentRuntimePreferences();
    const serviceTier = serviceTierForModel(model, currentPreferences.serviceTier);
    commitRuntimePreferences({
      ...currentPreferences,
      model,
      serviceTier,
      reasoningEffort: reasoningEffortForModel(
        model,
        reasoningEffort ?? currentPreferences.reasoningEffort,
      ),
    });
  }

  function changeSelectedServiceTier(serviceTier: string | undefined) {
    const currentPreferences = currentRuntimePreferences();
    const selectedModel = currentPreferences.model;
    const catalogModel = modelForSelection(models, selectedModel);
    const model = serviceTier ? (selectedModel ?? catalogModel?.model) : selectedModel;
    const hasUnknownSelectedModel = Boolean(selectedModel && !catalogModel);
    const isCurrentCustomServiceTier = Boolean(
      serviceTier && serviceTier === currentPreferences.serviceTier,
    );
    commitRuntimePreferences({
      ...currentPreferences,
      ...(model ? { model } : {}),
      serviceTier:
        hasUnknownSelectedModel || isCurrentCustomServiceTier
          ? serviceTier
          : serviceTierForModel(model, serviceTier),
    });
  }

  function changeSelectedReasoningEffort(reasoningEffort: ReasoningEffort | undefined) {
    const currentPreferences = currentRuntimePreferences();
    commitRuntimePreferences({
      ...currentPreferences,
      reasoningEffort,
    });
  }

  function workspacePreferencesForPath(
    targetWorkspacePath: string | undefined,
    status: Awaited<ReturnType<typeof serverStateQueryFns.status>> | undefined,
  ) {
    if (!targetWorkspacePath) {
      return undefined;
    }
    const workspacePreferences =
      status?.runtimePreferencesByWorkspacePath[targetWorkspacePath] ??
      (status?.workspacePath === targetWorkspacePath ? status.preferences : undefined) ??
      readCachedWorkspaceRuntimePreferences(getCodexRelayServerUrl(), targetWorkspacePath);
    return workspacePreferences;
  }

  function openThreadDrawer() {
    Keyboard.dismiss();
    requestAnimationFrame(() => {
      drawerNavigation.openDrawer?.();
    });
    hapticMediumImpact();
  }

  function toggleThreadSidebar() {
    Keyboard.dismiss();
    toggleSidebar();
    hapticMediumImpact();
  }

  function toggleWorkspacePreview() {
    Keyboard.dismiss();
    const nextVisible = !isWidePreviewVisible;
    setWidePreviewVisible(nextVisible);
    setActivePagerPage(nextVisible ? 1 : 0);
    hapticMediumImpact();
  }

  const onWideLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    setWideLayoutWidth((current) => (current === nextWidth ? current : nextWidth));
  }, []);

  useEffect(() => {
    if (wideLayoutWidth <= 0) {
      return;
    }

    setPreviewPaneWidth((current) => clampPreviewPaneWidth(current, wideLayoutWidth));
  }, [wideLayoutWidth]);

  const clampedPreviewPaneWidth = clampPreviewPaneWidth(previewPaneWidth, wideLayoutWidth);
  const showsWidePreviewPane = hasPairedSession && usesWideLayout && isWidePreviewVisible;
  const wideChatPaneWidth =
    wideLayoutWidth > 0
      ? Math.max(
          MIN_CHAT_PANE_WIDTH,
          wideLayoutWidth -
            (showsWidePreviewPane ? clampedPreviewPaneWidth + PREVIEW_RESIZE_HANDLE_WIDTH : 0),
        )
      : 0;

  const beginPreviewResize = useCallback(() => {
    previewResizeStartWidthRef.current = clampedPreviewPaneWidth;
    hapticSelection();
  }, [clampedPreviewPaneWidth]);

  const resizePreview = useCallback(
    (translationX: number) => {
      setPreviewPaneWidth(
        clampPreviewPaneWidth(previewResizeStartWidthRef.current - translationX, wideLayoutWidth),
      );
    },
    [wideLayoutWidth],
  );

  const previewResizeGesture = useMemo(
    () =>
      Gesture.Pan()
        .runOnJS(true)
        .onBegin(beginPreviewResize)
        .onUpdate((event) => resizePreview(event.translationX)),
    [beginPreviewResize, resizePreview],
  );

  const showMessageCopiedToast = useCallback(() => {
    copyToastIdRef.current += 1;
    setCopyToast({ id: copyToastIdRef.current });
  }, []);

  const isPairing = isPastePairing || isHandlingScan;
  const isWorkspacePreviewVisible = usesWideLayout
    ? showsWidePreviewPane
    : hasPairedSession && activePagerPage === 1;
  const chatTrailingActions: ChatShellAction[] = hasPairedSession
    ? [
        {
          disabled: isRunning,
          icon: "newThread",
          label: "New thread",
          onPress: createNewThread,
        },
        {
          icon: usesWideLayout ? (isWidePreviewVisible ? "previewHide" : "preview") : "preview",
          label: usesWideLayout
            ? isWidePreviewVisible
              ? "Hide workspace preview"
              : "Show workspace preview"
            : "Workspace preview",
          onPress: usesWideLayout
            ? toggleWorkspacePreview
            : () =>
                openWorkspacePreview({
                  protocol: WORKSPACE_PREVIEW_OPEN_PROTOCOL,
                  tab: "git",
                  workspacePath: activeWorkspacePath,
                }),
        },
      ]
    : [];
  const chatPane = (
    <ChatShell
      banner={
        <Animated.View layout={chatBannerLayoutTransition} style={styles.bannerStack}>
          <ConnectionBanner
            connection={connection}
            error={error}
            hasPairedSession={hasPairedSession}
            serverUrl={serverUrl}
            workspacePath={workspacePath}
            onRefresh={refresh}
            onScanConnect={openScanner}
          />
          {activeThreadId && activeThreadSnapshotError ? (
            <View accessibilityRole="alert" style={styles.concurrentTurnBanner}>
              <ThemedText type="smallBold" style={styles.concurrentTurnTitle}>
                Conversation snapshot unavailable
              </ThemedText>
              <ThemedText type="small" themeColor="textSecondary">
                {activeThreadSnapshotError}
              </ThemedText>
              <Pressable
                accessibilityLabel="Retry loading this conversation"
                accessibilityRole="button"
                disabled={isLoadingSelectedThreadMessages}
                onPress={() => retryThreadSnapshot(activeThreadId)}
                style={({ pressed }) => [styles.snapshotRetryButton, pressed && styles.pressed]}
              >
                <ThemedText type="smallBold">Retry</ThemedText>
              </Pressable>
            </View>
          ) : null}
          {activeThreadId && liveSyncNotice ? (
            <View accessibilityRole="alert" style={styles.concurrentTurnBanner}>
              <ThemedText type="smallBold" style={styles.concurrentTurnTitle}>
                {liveSync.label === "Live" ? "Relay-only task" : `${liveSync.label} sync`}
              </ThemedText>
              <ThemedText type="small" themeColor="textSecondary">
                {liveSyncNotice}
              </ThemedText>
            </View>
          ) : null}
          {concurrentTurnWarning ? (
            <View accessibilityRole="alert" style={styles.concurrentTurnBanner}>
              <ThemedText type="smallBold" style={styles.concurrentTurnTitle}>
                Active in another client
              </ThemedText>
              <ThemedText type="small" themeColor="textSecondary">
                {concurrentTurnWarning}
              </ThemedText>
            </View>
          ) : null}
          {presenceNotice ? (
            <View accessibilityRole="summary" style={styles.concurrentTurnBanner}>
              <ThemedText type="smallBold" style={styles.concurrentTurnTitle}>
                {otherClientPresence ? "Cross-client presence" : "Shared runtime"}
              </ThemedText>
              <ThemedText type="small" themeColor="textSecondary">
                {presenceNotice}
              </ThemedText>
            </View>
          ) : null}
        </Animated.View>
      }
      composerDisabled={connection === "offline"}
      composerInputEditable={connection !== "offline" || hasPairedSession}
      composerSendDisabled={liveSyncSendBlocked}
      composerFocusRecoveryKey={connection}
      collaborationMode={collaborationMode}
      composerFocusRequestKey={composerFocusRequestKey}
      composerFooter={
        <ChatControls
          models={activeModels}
          runtimeMode={runtimeMode}
          selectedReasoningEffort={activeProvider === "codex" ? selectedReasoningEffort : undefined}
          selectedServiceTier={activeProvider === "codex" ? selectedServiceTier : undefined}
          selectedModel={selectedModel}
          showRuntimeControls={activeProvider === "codex"}
          onRuntimeModeChange={changeRuntimeMode}
          onSelectedReasoningEffortChange={changeSelectedReasoningEffort}
          onSelectedServiceTierChange={changeSelectedServiceTier}
          onSelectedModelChange={changeSelectedModel}
        />
      }
      contextWindowUsage={contextWindowUsage}
      goal={activeThread?.goal ?? null}
      inputNativeID={CHAT_INPUT_NATIVE_ID}
      isAttachingFile={isAttachingFiles}
      isAttachingImage={isAttachingImages}
      isLoadingMessages={isLoadingMessages}
      isRunning={isRunning}
      leadingAction={{
        icon: usesExpandedSidebar ? (isSidebarVisible ? "sidebarHide" : "sidebarShow") : "menu",
        label: usesExpandedSidebar
          ? isSidebarVisible
            ? "Hide threads"
            : "Show threads"
          : "Open threads",
        onPress: usesExpandedSidebar ? toggleThreadSidebar : openThreadDrawer,
      }}
      messages={messages}
      onAttachFile={attachFilesFromDevice}
      onAttachImage={attachImagesFromGallery}
      onCancel={stopRun}
      onCollaborationModeChange={changeCollaborationMode}
      onAddPlanContext={addPlanContext}
      onImplementPlan={implementPlan}
      onIgnoreInputRequest={(request) => void ignoreInputRequest(request)}
      onMessageCopied={showMessageCopiedToast}
      onOpenMarkdownAttachment={openMarkdownAttachmentPreview}
      onRefreshUsageStatus={() => refreshUsageStatus()}
      onSubmitInputRequest={(request, answers) => void submitInputRequest(request, answers)}
      onRemoveQueuedPrompt={(item) => void removeQueuedPrompt(item)}
      onRestoreQueuedPrompt={(item) => void restoreQueuedPrompt(item)}
      onSend={() => sendPrompt()}
      onSteerQueuedPrompt={(item) => void steerQueuedPrompt(item)}
      onClearGoal={clearThreadGoal}
      onSaveGoal={saveThreadGoalObjective}
      onToggleGoalPause={toggleThreadGoalPause}
      pendingInputRequest={pendingInputRequest}
      queuedPrompts={queuedPrompts}
      rateLimitBuckets={rateLimitBuckets}
      skills={skills}
      skillsLoadState={skillsLoadState}
      subtitle={`${liveSyncHeaderLabel} · ${activeWorkspacePath ?? "codex-relay"}`}
      threadId={activeThreadId}
      title={activeThread?.title ?? "Agent Relay"}
      trailingActions={chatTrailingActions}
      workspacePath={activeWorkspacePath}
    />
  );
  const workspacePreviewPane = (
    <WorkspacePreviewSurface
      key={activeThreadId ?? "no-thread"}
      isFocused={isWorkspacePreviewVisible}
      isRunning={isRunning}
      isLoadingChanges={isLoadingChanges}
      serverUrl={serverUrl}
      workspaceChanges={workspaceChanges}
      workspaceChangesError={workspaceChangesError}
      workspacePath={activeWorkspacePath}
      markdownPreviewTarget={markdownPreviewTarget}
      webPreviewTarget={activeWebPreviewTarget}
      onClose={closeWorkspacePreview}
      onAttachWebPreviewScreenshot={attachWebPreviewScreenshot}
      showCloseButton
      onCheckoutBranch={checkoutBranch}
      onCommitPush={commitPush}
      onCreatePullRequest={createPullRequest}
      onRefreshChanges={loadWorkspaceChanges}
    />
  );

  return (
    <>
      {usesWideLayout ? (
        <View onLayout={onWideLayout} style={styles.wideLayout}>
          <View
            style={[
              styles.wideChatPane,
              wideLayoutWidth > 0 ? { width: wideChatPaneWidth } : styles.wideChatPaneInitial,
            ]}
          >
            {chatPane}
          </View>
          {showsWidePreviewPane ? (
            <>
              <GestureDetector gesture={previewResizeGesture}>
                <Animated.View
                  accessibilityLabel="Resize workspace preview"
                  style={styles.previewResizeHandle}
                >
                  <View style={styles.previewResizeGrip} />
                </Animated.View>
              </GestureDetector>
              <View
                style={[
                  styles.widePreviewPane,
                  wideLayoutWidth > 0
                    ? { width: clampedPreviewPaneWidth }
                    : styles.widePreviewPaneInitial,
                ]}
              >
                {workspacePreviewPane}
              </View>
            </>
          ) : null}
        </View>
      ) : hasPairedSession ? (
        <PagerView
          ref={pagerRef}
          initialPage={activePagerPage}
          onPageSelected={(event) => setActivePagerPage(event.nativeEvent.position)}
          style={styles.pager}
        >
          <View key="chat" collapsable={false} style={styles.pagerPage}>
            {chatPane}
          </View>
          <View key="changes" collapsable={false} style={styles.pagerPage}>
            {workspacePreviewPane}
          </View>
        </PagerView>
      ) : (
        <View style={styles.pagerPage}>{chatPane}</View>
      )}
      {copyToast ? (
        <AppToast
          key={copyToast.id}
          durationMs={COPY_TOAST_VISIBLE_MS}
          title="Copied to clipboard"
          message="Message Markdown copied."
          visible
          onDismiss={() =>
            setCopyToast((current) => (current?.id === copyToast.id ? undefined : current))
          }
        />
      ) : null}
      {connectionErrorToast ? (
        <AppToast
          key={connectionErrorToast.id}
          title="Pairing needs attention"
          message={connectionErrorToast.message}
          visible
          onDismiss={() =>
            setConnectionErrorToast((current) =>
              current?.id === connectionErrorToast.id ? undefined : current,
            )
          }
        />
      ) : null}
      <Modal
        animationType="slide"
        onRequestClose={() => setPastePairOpen(false)}
        presentationStyle="pageSheet"
        visible={isPastePairOpen}
      >
        <SafeAreaView edges={["top", "left", "right"]} style={styles.manualScreen}>
          <View style={styles.manualPanel}>
            <View style={styles.manualHeader}>
              <ThemedText type="smallBold" style={styles.manualTitle}>
                {pasteApprovalCode ? "Approve this phone" : "Pairing"}
              </ThemedText>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close pairing status"
                onPress={() => setPastePairOpen(false)}
                style={({ pressed }) => [styles.manualButtonSecondary, pressed && styles.pressed]}
              >
                <ThemedText type="smallBold">Close</ThemedText>
              </Pressable>
            </View>
            <View style={styles.manualFields}>
              <ThemedText type="small" themeColor="textSecondary">
                {pasteApprovalCode
                  ? "Finish pairing from the Terminal window where codex-relay is running."
                  : "QR recognized. Connecting to the relay..."}
              </ThemedText>
              {pasteApprovalCode ? (
                <View style={styles.manualApproval}>
                  <ThemedText type="smallBold">Approval code</ThemedText>
                  <ThemedText style={styles.manualApprovalCode}>{pasteApprovalCode}</ThemedText>
                  <ThemedText type="small" themeColor="textSecondary">
                    Run this on your computer:
                  </ThemedText>
                  <ThemedText style={styles.manualApprovalCommand}>
                    {approvalCommand(pasteApprovalCode, pasteApprovalServerUrl)}
                  </ThemedText>
                </View>
              ) : null}
            </View>
            <View style={styles.manualStatus}>
              <ThemedText type="smallBold" style={styles.manualStatusText}>
                {pasteApprovalCode ? "Waiting for approval" : isPairing ? "Pairing" : "Ready"}
              </ThemedText>
            </View>
          </View>
        </SafeAreaView>
      </Modal>
      <Modal
        animationType="slide"
        onRequestClose={() => setScannerOpen(false)}
        presentationStyle="fullScreen"
        visible={isScannerOpen}
      >
        <View style={styles.scannerScreen}>
          {cameraPermission?.granted ? (
            <CameraView
              active={isScannerOpen}
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              facing="back"
              onBarcodeScanned={isHandlingScan ? undefined : handleBarcodeScanned}
              style={styles.camera}
            />
          ) : (
            <View style={styles.scannerPermissionPanel}>
              <View
                accessible
                accessibilityLabel="Camera access is off. Allow camera access to scan the connection QR."
                style={styles.scannerPermissionCard}
              >
                <ThemedText type="smallBold" style={styles.scannerPermissionTitle}>
                  Camera access is off
                </ThemedText>
                <ThemedText
                  type="small"
                  themeColor="textSecondary"
                  style={styles.scannerPermissionCopy}
                >
                  Allow camera access to scan the connection QR, or close this screen and pair
                  another way.
                </ThemedText>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    cameraPermission?.canAskAgain === false
                      ? "Open app settings for camera access"
                      : "Try camera permission again"
                  }
                  onPress={
                    cameraPermission?.canAskAgain === false
                      ? () => void Linking.openSettings()
                      : () => void retryCameraPermission()
                  }
                  style={({ pressed }) => [
                    styles.scannerPermissionAction,
                    pressed && styles.pressed,
                  ]}
                >
                  <ThemedText type="smallBold" style={styles.scannerPermissionActionText}>
                    {cameraPermission?.canAskAgain === false ? "Open Settings" : "Try Again"}
                  </ThemedText>
                </Pressable>
              </View>
            </View>
          )}
          <SafeAreaView edges={["top", "left", "right"]} style={styles.scannerOverlay}>
            <View style={styles.scannerHeader}>
              <ThemedText type="smallBold" style={styles.scannerTitle}>
                {isHandlingScan ? "Pairing" : "Scan connection QR"}
              </ThemedText>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close QR scanner"
                onPress={() => setScannerOpen(false)}
                style={({ pressed }) => [styles.scannerClose, pressed && styles.pressed]}
              >
                <ThemedText type="smallBold">Close</ThemedText>
              </Pressable>
            </View>
            <View style={styles.scannerFooter}>
              <ThemedText type="smallBold" style={styles.scannerMessage}>
                {scannerMessage}
              </ThemedText>
            </View>
          </SafeAreaView>
        </View>
      </Modal>
    </>
  );
}

function dismissKeyboardForWorkspacePreview() {
  Keyboard.dismiss();
  void KeyboardController.dismiss().catch(() => undefined);
}

function promptAttachmentsForRequest(attachments: LocalPromptAttachment[]): ApiPromptAttachment[] {
  return attachments.map(({ mimeType, name, path, type, url }) => ({
    mimeType,
    name,
    path,
    type: type ?? "image",
    url,
  }));
}

function workspaceRelativeMarkdownPath(path: string, workspacePath: string | undefined) {
  const normalizedPath = decodeAttachmentPath(path)
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "");
  const normalizedWorkspacePath = workspacePath?.replace(/\\/g, "/").replace(/\/+$/, "");

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(normalizedPath)) {
    return undefined;
  }

  if (!normalizedPath.startsWith("/")) {
    return normalizedPath;
  }

  if (normalizedWorkspacePath && normalizedPath.startsWith(`${normalizedWorkspacePath}/`)) {
    return normalizedPath.slice(normalizedWorkspacePath.length + 1);
  }

  return undefined;
}

function decodeAttachmentPath(path: string) {
  if (!path.startsWith("file://")) {
    return path;
  }

  try {
    return decodeURIComponent(new URL(path).pathname);
  } catch {
    return path;
  }
}

function localAttachmentFromPromptAttachment(
  attachment: ApiPromptAttachment,
  index: number,
): LocalPromptAttachment {
  const uri = attachment.url ? resolveCodexRelayUrl(attachment.url) : (attachment.path ?? "");
  return {
    id: `queued-${Date.now()}-${index}`,
    mimeType: attachment.mimeType,
    name: attachment.name,
    path: attachment.path ?? uri,
    type: attachment.type,
    uri,
    url: attachment.url,
  };
}

function promptSkillsForRequest(skills: AgentSkill[]): ApiPromptSkill[] {
  return skills.map(({ name, path }) => ({ name, path }));
}

function promptSkillsForRequestFromPrompt(
  prompt: string,
  selectedSkills: AgentSkill[],
  availableSkills: AgentSkill[],
): ApiPromptSkill[] {
  const candidates = mergeAgentSkills(selectedSkills, availableSkills);
  const skillsInPrompt = agentSkillsFromPromptMarkdown(prompt, candidates, selectedSkills);
  return promptSkillsForRequest(mergeAgentSkills(skillsInPrompt, selectedSkills));
}

function agentSkillsFromPromptMarkdown(
  prompt: string,
  availableSkills: AgentSkill[],
  selectedSkills: AgentSkill[],
) {
  const orderedMatches: Array<{ index: number; skill: AgentSkill }> = [];
  const skillByPath = new Map(availableSkills.map((skill) => [skill.path, skill]));
  const linkRegex = /\[((?:\\.|[^\]\\])*)\]\(([^)]*)\)/g;
  let cursor = 0;
  let linkMatch: RegExpExecArray | null;
  while ((linkMatch = linkRegex.exec(prompt))) {
    orderedMatches.push(
      ...agentSkillTextMatches(prompt.slice(cursor, linkMatch.index), cursor, selectedSkills),
    );
    const label = linkMatch[1] ?? "";
    const url = linkMatch[2] ?? "";
    const skill = skillFromMarkdownMention(label, url, skillByPath);
    if (skill) {
      orderedMatches.push({ index: linkMatch.index, skill });
    }
    cursor = linkMatch.index + linkMatch[0].length;
  }
  orderedMatches.push(...agentSkillTextMatches(prompt.slice(cursor), cursor, selectedSkills));

  const seen = new Set<string>();
  return orderedMatches
    .sort((left, right) => left.index - right.index)
    .flatMap(({ skill }) => {
      const key = agentSkillKey(skill);
      if (seen.has(key)) {
        return [];
      }
      seen.add(key);
      return [skill];
    });
}

function agentSkillTextMatches(segment: string, offset: number, skills: AgentSkill[]) {
  const matches: Array<{ index: number; skill: AgentSkill }> = [];
  for (const skill of skills) {
    for (const candidate of promptSkillMentionTextCandidates(skill)) {
      if (!candidate.startsWith("$")) {
        continue;
      }
      const index = findStandaloneToken(segment, candidate);
      if (index !== -1) {
        matches.push({ index: offset + index, skill });
        break;
      }
    }
  }
  return matches;
}

function skillFromMarkdownMention(
  label: string,
  url: string,
  skillByPath: Map<string, AgentSkill>,
) {
  const skill = skillByPath.get(safeDecodeMarkdownUrl(url));
  if (!skill) {
    return undefined;
  }
  return promptSkillMentionTextCandidates(skill).includes(unescapeMarkdownText(label).trim())
    ? skill
    : undefined;
}

function safeDecodeMarkdownUrl(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function unescapeMarkdownText(value: string) {
  return value.replace(/\\([\\[\]])/g, "$1");
}

function findStandaloneToken(value: string, token: string) {
  const match = new RegExp(`(^|\\s)${escapeRegExp(token)}(?=$|\\s)`).exec(value);
  return match ? match.index + (match[1]?.length ?? 0) : -1;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function agentSkillsFromPromptSkills(skills: ApiPromptSkill[], availableSkills: AgentSkill[]) {
  return skills.map((skill) => {
    const availableSkill = availableSkills.find(
      (candidate) => candidate.path === skill.path || candidate.name === skill.name,
    );
    if (availableSkill) {
      return availableSkill;
    }
    return {
      description: undefined,
      displayName: promptSkillDisplayName(skill),
      id: skill.path,
      name: skill.name,
      path: skill.path,
      source: "workspace" as const,
      sourceLabel: "skill",
    };
  });
}

function subscribeToPairingLinks(onUrl: (url: string) => void) {
  const urlListener = Linking.addEventListener("url", (event) => {
    onUrl(event.url);
  });
  return () => urlListener.remove();
}

function mergeAgentSkills(currentSkills: AgentSkill[], nextSkills: AgentSkill[]) {
  const seen = new Set(currentSkills.map(agentSkillKey));
  const merged = [...currentSkills];
  for (const skill of nextSkills) {
    const key = agentSkillKey(skill);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    merged.push(skill);
  }
  return merged;
}

function agentSkillKey(skill: Pick<AgentSkill, "name" | "path">) {
  return `${skill.name}:${skill.path}`;
}

function titleFromPrompt(prompt: string) {
  const firstLine = prompt.split(/\r?\n/, 1)[0].trim();
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
}

function skillQueryLoadState(query: {
  data?: { skills: AgentSkill[] };
  error: unknown;
  isError: boolean;
  isFetching: boolean;
  isLoading: boolean;
}) {
  if (query.data) {
    return "loaded" as const;
  }
  if (query.isError || query.error) {
    return "failed" as const;
  }
  return query.isLoading || query.isFetching ? ("loading" as const) : ("idle" as const);
}

function indexThreadsById(threads: ThreadSummary[]) {
  const threadsById: Record<string, ThreadSummary> = {};
  for (const thread of threads) {
    threadsById[thread.id] = thread;
  }
  return threadsById;
}

function commitMessageForWorkspaceChanges(changes: WorkspaceChangesResponse) {
  const changedFileCount =
    changes.files.length > 0 ? changes.files.length : changes.stats.filesChanged;

  if (changedFileCount === 1) {
    const filePath = changes.files[0]?.path;
    if (filePath) {
      return `chore: update ${basename(filePath)}`.slice(0, 240);
    }
  }

  if (changedFileCount > 1) {
    return `chore: update ${changedFileCount} workspace files`;
  }

  return "chore: update workspace changes";
}

function basename(path: string) {
  return path.split("/").filter(Boolean).at(-1) ?? path;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Unable to reach the Agent Relay server.";
}

function scannerPairingFailureMessage(error: unknown) {
  return isPairingQrPayloadError(error)
    ? "This is not the Agent Relay QR. Scan the QR shown on your computer."
    : "Could not connect. Use the same Wi-Fi or turn on Tailscale, then scan again.";
}

const invalidPairingQrAlertMessage =
  "Run npx codex-relay@latest on your computer, then scan the QR shown there.";

const pairingFailureAlertMessage =
  "Use the same Wi-Fi on your phone and computer. If that is not possible, turn on Tailscale on both devices and scan again.";

async function safeAsyncValue<T>(callback: () => Promise<T>) {
  try {
    return await callback();
  } catch {
    return undefined;
  }
}

function delay(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function approvalCommand(approvalCode: string, serverUrl?: string) {
  const port = approvalPort(serverUrl);
  return port && port !== "8787"
    ? `PORT=${port} npx codex-relay@latest approve ${approvalCode}`
    : `npx codex-relay@latest approve ${approvalCode}`;
}

function approvalMessage(approvalCode: string, serverUrl?: string) {
  return `Run ${approvalCommand(approvalCode, serverUrl)} in the server terminal.`;
}

function approvalPort(serverUrl?: string) {
  if (!serverUrl) {
    return undefined;
  }

  try {
    return new URL(serverUrl).port;
  } catch {
    return undefined;
  }
}

function readScannedPayload(result: unknown) {
  if (!result || typeof result !== "object") {
    return undefined;
  }

  const record = result as Record<string, unknown>;
  const nativeEvent = record.nativeEvent;
  if (nativeEvent && typeof nativeEvent === "object") {
    return readScannedPayload(nativeEvent);
  }

  return typeof record.data === "string"
    ? record.data
    : typeof record.raw === "string"
      ? record.raw
      : undefined;
}

function isBarcodeScannerCancellation(error: unknown) {
  return error instanceof Error && error.message.toLowerCase().includes("cancel");
}

function clampPreviewPaneWidth(value: number, layoutWidth: number) {
  if (layoutWidth <= 0) {
    return value;
  }

  const availableWidth = Math.max(0, layoutWidth - PREVIEW_RESIZE_HANDLE_WIDTH);
  const minPreviewWidth = Math.min(MIN_PREVIEW_PANE_WIDTH, availableWidth * 0.45);
  const minChatWidth = Math.min(MIN_CHAT_PANE_WIDTH, availableWidth * 0.55);
  const maxPreviewWidth = Math.max(minPreviewWidth, availableWidth - minChatWidth);
  return Math.min(maxPreviewWidth, Math.max(minPreviewWidth, value));
}

const chatBannerLayoutTransition = LinearTransition.duration(180);

const styles = StyleSheet.create({
  pressed: {
    opacity: 0.7,
  },
  pager: {
    flex: 1,
  },
  pagerPage: {
    flex: 1,
  },
  wideLayout: {
    backgroundColor: Colors.dark.background,
    flex: 1,
    flexDirection: "row",
  },
  wideChatPane: {
    minWidth: 0,
  },
  wideChatPaneInitial: {
    flex: 1,
  },
  widePreviewPane: {
    minWidth: 0,
  },
  widePreviewPaneInitial: {
    flex: 1.08,
  },
  previewResizeGrip: {
    backgroundColor: "rgba(255, 255, 255, 0.22)",
    borderRadius: 1,
    height: 44,
    marginLeft: -1,
    opacity: 0.72,
    width: 2,
  },
  previewResizeHandle: {
    alignItems: "flex-start",
    borderLeftColor: "rgba(255, 255, 255, 0.08)",
    borderLeftWidth: StyleSheet.hairlineWidth,
    justifyContent: "center",
    width: PREVIEW_RESIZE_HANDLE_WIDTH,
  },
  bannerStack: {
    flexShrink: 0,
    gap: Spacing.one,
  },
  concurrentTurnBanner: {
    backgroundColor: "rgba(214, 153, 64, 0.1)",
    borderColor: "rgba(214, 153, 64, 0.38)",
    borderRadius: 8,
    borderWidth: 1,
    gap: Spacing.one,
    marginHorizontal: Spacing.three,
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.two,
  },
  concurrentTurnTitle: {
    color: "#E7B665",
  },
  snapshotRetryButton: {
    alignSelf: "flex-start",
    backgroundColor: "rgba(255, 255, 255, 0.08)",
    borderColor: "rgba(231, 182, 101, 0.32)",
    borderRadius: 13,
    borderWidth: 1,
    paddingHorizontal: Spacing.two,
    paddingVertical: Spacing.one,
  },
  scannerScreen: {
    backgroundColor: Colors.dark.background,
    flex: 1,
  },
  camera: {
    ...StyleSheet.absoluteFillObject,
  },
  scannerOverlay: {
    flex: 1,
    justifyContent: "space-between",
  },
  scannerHeader: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
    paddingHorizontal: Spacing.four,
    paddingTop: Spacing.three,
  },
  scannerTitle: {
    backgroundColor: "rgba(42, 42, 42, 0.78)",
    borderColor: "rgba(255, 255, 255, 0.14)",
    borderRadius: 18,
    borderWidth: 1,
    overflow: "hidden",
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.two,
  },
  scannerClose: {
    backgroundColor: "rgba(42, 42, 42, 0.78)",
    borderColor: "rgba(255, 255, 255, 0.14)",
    borderRadius: 18,
    borderWidth: 1,
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.two,
  },
  scannerFooter: {
    alignItems: "center",
    gap: Spacing.three,
    paddingBottom: Spacing.four,
    paddingHorizontal: Spacing.four,
  },
  scannerMessage: {
    backgroundColor: "rgba(42, 42, 42, 0.78)",
    borderColor: "rgba(255, 255, 255, 0.14)",
    borderRadius: 18,
    borderWidth: 1,
    overflow: "hidden",
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.two,
    textAlign: "center",
  },
  scannerPermissionPanel: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
    padding: Spacing.four,
  },
  scannerPermissionCard: {
    backgroundColor: Colors.dark.backgroundElement,
    borderColor: "rgba(255, 255, 255, 0.14)",
    borderRadius: 8,
    borderWidth: 1,
    gap: Spacing.three,
    maxWidth: 340,
    padding: Spacing.four,
    width: "100%",
  },
  scannerPermissionTitle: {
    fontSize: 17,
    lineHeight: 22,
    textAlign: "center",
  },
  scannerPermissionCopy: {
    textAlign: "center",
  },
  scannerPermissionAction: {
    alignItems: "center",
    backgroundColor: "rgba(255, 255, 255, 0.08)",
    borderColor: "rgba(132, 145, 165, 0.24)",
    borderRadius: 8,
    borderWidth: 1,
    minHeight: 40,
    justifyContent: "center",
    paddingHorizontal: Spacing.three,
  },
  scannerPermissionActionText: {
    color: Colors.dark.text,
  },
  manualScreen: {
    backgroundColor: Colors.dark.background,
    flex: 1,
  },
  manualPanel: {
    gap: Spacing.three,
    padding: Spacing.four,
  },
  manualHeader: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
  },
  manualTitle: {
    fontSize: 20,
    lineHeight: 26,
  },
  manualFields: {
    gap: Spacing.two,
  },
  manualApproval: {
    backgroundColor: "rgba(255, 255, 255, 0.06)",
    borderColor: "rgba(255, 255, 255, 0.12)",
    borderRadius: 8,
    borderWidth: 1,
    gap: Spacing.two,
    padding: Spacing.three,
  },
  manualApprovalCode: {
    color: Colors.dark.text,
    fontFamily: Fonts.monoMedium,
    fontSize: 24,
    lineHeight: 30,
  },
  manualApprovalCommand: {
    color: Colors.dark.text,
    fontFamily: Fonts.monoMedium,
    fontSize: 13,
    lineHeight: 18,
  },
  manualButtonSecondary: {
    backgroundColor: "rgba(255, 255, 255, 0.08)",
    borderColor: "rgba(132, 145, 165, 0.24)",
    borderRadius: 13,
    borderWidth: 1,
    paddingHorizontal: Spacing.two,
    paddingVertical: Spacing.one,
  },
  manualStatus: {
    alignItems: "center",
    backgroundColor: "rgba(255, 255, 255, 0.08)",
    borderColor: "rgba(255, 255, 255, 0.12)",
    borderRadius: 8,
    borderWidth: 1,
    minHeight: 48,
    justifyContent: "center",
  },
  manualStatusText: {
    fontSize: 14,
    lineHeight: 18,
  },
});
