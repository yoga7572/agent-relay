import "react-native-get-random-values";

import {
  ArchiveThreadResponseSchema,
  CheckoutWorkspaceBranchRequestSchema,
  CommitPushWorkspaceRequestSchema,
  CodexAppsListResponseSchema,
  CodexPluginListResponseSchema,
  CodexPluginMutationResponseSchema,
  CodexPluginRequestSchema,
  CreateThreadResponseSchema,
  CreateWorkspaceWorktreeRequestSchema,
  CreateWorkspaceWorktreeResponseSchema,
  DeleteThreadResponseSchema,
  ForkThreadRequestSchema,
  FileAttachmentUploadResponseSchema,
  InterruptThreadRunResponseSchema,
  ImageAttachmentUploadResponseSchema,
  ListModelsResponseSchema,
  ListQueuedThreadInputsResponseSchema,
  ListSkillsResponseSchema,
  ListThreadsResponseSchema,
  ListWorkspaceFilesResponseSchema,
  ListWorkspaceDirectoriesResponseSchema,
  ListWorkspaceWorktreesResponseSchema,
  PairResponseSchema,
  ProviderDoctorResponseSchema,
  PruneWorkspaceWorktreesRequestSchema,
  PushNotificationSettingsResponseSchema,
  QueuedThreadInputActionResponseSchema,
  RateLimitsResponseSchema,
  RenameThreadRequestSchema,
  RemoveWorkspaceWorktreeRequestSchema,
  ReviewThreadRequestSchema,
  ReviewThreadResponseSchema,
  ResolveApprovalResponseSchema,
  RuntimePreferencesResponseSchema,
  RunThreadResponseSchema,
  StatusResponseSchema,
  SubmitThreadInputResponseSchema,
  ThreadContextWindowResponseSchema,
  ThreadDetailResponseSchema,
  ThreadGoalResponseSchema,
  ThreadMessageDetailResponseSchema,
  ThreadMutationResponseSchema,
  RegisterPushNotificationRequestSchema,
  UpdateThreadGoalRequestSchema,
  UpdateWorkspaceFileContentRequestSchema,
  UpdateRuntimePreferencesRequestSchema,
  VersionResponseSchema,
  WorkspaceFileContentResponseSchema,
  WorkspaceChangesResponseSchema,
  WorkspaceGitActionResponseSchema,
  WorkspaceWorktreeMutationResponseSchema,
  WorkspaceTailscaleServeRequestSchema,
  WorkspaceTailscaleServeResponseSchema,
  WorkspaceTerminalOutputResponseSchema,
  WorkspaceTerminalSessionResponseSchema,
  apiPaths,
  type ArchiveThreadResponse,
  type CheckoutWorkspaceBranchRequest,
  type CommitPushWorkspaceRequest,
  type CodexAppsListResponse,
  type CodexPluginListResponse,
  type CodexPluginMutationResponse,
  type CodexPluginRequest,
  type CreateThreadRequest,
  type CreateThreadResponse,
  type CreateWorkspaceWorktreeRequest,
  type CreateWorkspaceWorktreeResponse,
  type DeleteThreadResponse,
  type ForkThreadRequest,
  type FileAttachmentUploadResponse,
  type ImageAttachmentUploadResponse,
  type ListModelsResponse,
  type ListQueuedThreadInputsResponse,
  type ListSkillsResponse,
  type ListThreadsResponse,
  type ListWorkspaceFilesResponse,
  type ListWorkspaceDirectoriesResponse,
  type ListWorkspaceWorktreesResponse,
  type ProviderDoctorResponse,
  type PruneWorkspaceWorktreesRequest,
  type PushNotificationSettingsResponse,
  type QueuedThreadInputActionResponse,
  type RateLimitsResponse,
  type RenameThreadRequest,
  type RemoveWorkspaceWorktreeRequest,
  type ReviewThreadRequest,
  type ReviewThreadResponse,
  type ResolveApprovalRequest,
  type ResolveApprovalResponse,
  type RuntimePreferencesResponse,
  type RegisterPushNotificationRequest,
  type RunThreadRequest,
  type RunThreadResponse,
  type StatusResponse,
  type StreamThreadRunRequest,
  type StreamThreadRunEvent,
  type SubmitThreadInputResponse,
  type ThreadContextWindowResponse,
  type ThreadDetailResponse,
  type ThreadGoalResponse,
  type ThreadMessageDetailField,
  type ThreadMessageDetailResponse,
  type ThreadMutationResponse,
  type UpdateThreadGoalRequest,
  type UpdateWorkspaceFileContentRequest,
  type UpdateRuntimePreferencesRequest,
  type VersionResponse,
  type WorkspaceFileContentResponse,
  type WorkspaceChangesResponse,
  type WorkspaceGitActionResponse,
  type WorkspaceWorktreeMutationResponse,
  type WorkspaceSelectionRequest,
  type WorkspaceTailscaleServeRequest,
  type WorkspaceTailscaleServeResponse,
  type WorkspaceTerminalOutputResponse,
  type WorkspaceTerminalSessionResponse,
} from "codex-relay/api-schema";
import { Platform } from "react-native";
import { dfetch, dfetchStream } from "react-native-direct-fetch";
import { fetch as nitroFetch } from "react-native-nitro-fetch";
import EventSource from "react-native-sse";
export type { CodexPlugin } from "codex-relay/api-schema";
import {
  attachApprovalCode,
  clearSecureSession,
  completeSecurePairing,
  createSecurePairingAttempt,
  decryptResponsePayload,
  encryptRequestPayload,
} from "./secure-transport";
import { createClientUserMessageId } from "./client-user-message-id";
import { startPairingTrialIfNeeded } from "./pairing-trial";
import { workspaceWorktreesRequestPath } from "./workspace-worktree-request";
import {
  parseThreadPresenceResponse,
  type ThreadPresenceHeartbeatRequest,
  type ThreadPresenceResponse,
} from "./thread-presence";
import {
  createThreadRunSseDispatcher,
  parseThreadRunStreamPayload,
  threadRunStreamEventTypes,
} from "./thread-run-stream";
import { requestWithNetworkTimeout, withTimeout } from "./network-timeout";
import {
  isClientTokenExpiredByInactivity,
  markInactiveSessionExpired,
  shouldClearClientSessionForInvalidStatus,
} from "./session-expiration";
import {
  clearCodexRelayServerUrlState,
  codexRelayStorage as storage,
  dedupeServerUrls,
  fallbackCodexRelayServerUrl,
  getCodexRelayServerUrl,
  getCodexRelayServerUrlCandidates,
  isCarrierGradePrivateIPv4Host,
  isLocalIPv6Host,
  isPrivateIPv4Host,
  normalizeServerUrl,
  saveCodexRelayServerUrlCandidates,
  setCodexRelayServerUrl,
  type CodexRelayServerUrlCandidate,
} from "./codex-relay-server-url-storage";

const skillsPath = "/v1/skills";
const skillsRequestTimeoutMs = 8000;
const clientSessionIdStorageKey = "codex-relay.client-session-id";
const clientTokenExpiresAtStorageKey = "codex-relay.client-token-expires-at";
const clientTokenStorageKey = "codex-relay.client-token";
const clientTokenRefreshLeewayMs = 24 * 60 * 60 * 1000;
const pairingConnectTimeoutMs = 2500;
const streamRequestTimeoutMs = 10 * 60 * 1000;
const terminalStreamRequestTimeoutMs = 24 * 60 * 60 * 1000;

type NetworkRequestInit = RequestInit & {
  timeoutMs?: number;
};

type PairingQrPayload = {
  serverPublicKey: string;
  serverUrl: string;
  serverUrls: string[];
};

export type ThreadStreamSnapshotMetadata = {
  runtimeId?: string;
  snapshotSeq?: number;
};

export type ThreadStreamEventMetadata = {
  eventId?: string;
  runtimeId?: string;
  seq?: number;
};

export type ThreadDetailWithStreamCursor = ThreadDetailResponse & ThreadStreamSnapshotMetadata;

type StreamThreadRunRequestWithCursor = StreamThreadRunRequest & {
  afterSeq?: number;
};

export type ThreadInputRequest = RunThreadRequest & {
  clientUserMessageId: string;
};

type ThreadRunStreamHandlers = {
  onEvent: (event: StreamThreadRunEvent, metadata?: ThreadStreamEventMetadata) => void;
  onError: (error: Error) => void;
  onClose?: () => void;
};

export {
  fallbackCodexRelayServerUrl,
  getCodexRelayServerUrl,
  getCodexRelayServerUrlCandidates,
  normalizeServerUrl,
  setCodexRelayServerUrl,
};
export type { CodexRelayServerUrlCandidate };

class CodexRelayApiError extends Error {
  code: string | undefined;
  status: number;

  constructor(message: string, status: number, code: string | undefined) {
    super(message);
    this.name = "CodexRelayApiError";
    this.status = status;
    this.code = code;
  }
}

class PairingCandidateConnectionError extends Error {
  serverUrl: string;

  constructor(serverUrl: string, cause: unknown) {
    super(`Could not reach ${serverUrl}: ${errorMessage(cause, "network error")}`);
    this.name = "PairingCandidateConnectionError";
    this.serverUrl = serverUrl;
  }
}

class PairingQrPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PairingQrPayloadError";
  }
}

export function isPairingQrPayloadError(error: unknown) {
  return error instanceof PairingQrPayloadError;
}

export function resolveCodexRelayUrl(url: string) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) {
    return url;
  }
  return `${getCodexRelayServerUrl()}${url.startsWith("/") ? "" : "/"}${url}`;
}

export function resolveCodexRelayImageUrl(url: string) {
  return resolveCodexRelayUrl(url);
}

export function codexRelayImageRequestHeaders() {
  const headers: Record<string, string> = {
    accept: "image/*",
    "x-codex-relay-client-session-id": getClientSessionId(),
  };
  const clientToken = storage.getString(clientTokenStorageKey);
  if (clientToken) {
    headers.authorization = `Bearer ${clientToken}`;
  }
  return headers;
}

export function signOutCodexRelaySession() {
  clearClientSession("signed-out");
  clearCodexRelayServerUrlState();
}

export function hasCodexRelaySession() {
  return Boolean(storage.getString(clientTokenStorageKey));
}

type ClientSessionClearReason = "inactive-expired" | "invalid" | "signed-out";

function clearClientSession(reason: ClientSessionClearReason) {
  storage.remove(clientTokenStorageKey);
  storage.remove(clientTokenExpiresAtStorageKey);
  clearSecureSession();
  if (reason === "inactive-expired") {
    markInactiveSessionExpired();
  }
}

function clearInvalidClientSession(status: number) {
  const expiresAt = storage.getString(clientTokenExpiresAtStorageKey);
  if (!shouldClearClientSessionForInvalidStatus(status, expiresAt)) {
    return;
  }
  const reason = isClientTokenExpiredByInactivity(expiresAt) ? "inactive-expired" : "invalid";
  clearClientSession(reason);
}

export async function pairWithQrPayload(
  payload: unknown,
  handlers?: { onApprovalCode?: (approvalCode: string, serverUrl: string) => void },
) {
  const pairingPayload = parsePairingQrPayload(payload);
  const connectionErrors: PairingCandidateConnectionError[] = [];

  for (const serverUrl of pairingPayload.serverUrls) {
    try {
      const paired = await pairWithApproval(serverUrl, pairingPayload.serverPublicKey, handlers);
      saveCodexRelayServerUrlCandidates([paired.serverUrl, ...pairingPayload.serverUrls]);
      return {
        ...pairingPayload,
        serverUrl: paired.serverUrl,
      };
    } catch (error) {
      if (!(error instanceof PairingCandidateConnectionError)) {
        throw error;
      }
      connectionErrors.push(error);
    }
  }

  throw new Error(pairingCandidateFailureMessage(connectionErrors));
}

async function pairWithApproval(
  serverUrl: string,
  serverPublicKey: string,
  handlers?: { onApprovalCode?: (approvalCode: string, serverUrl: string) => void },
) {
  const normalizedServerUrl = normalizeServerUrl(serverUrl);
  const securePairing = createSecurePairingAttempt({
    serverPublicKey,
    serverUrl: normalizedServerUrl,
  });

  const pairUrl = `${normalizedServerUrl}${apiPaths.pair}`;
  const response = await fetchWithNetworkContext(pairUrl, {
    method: "POST",
    timeoutMs: pairingConnectTimeoutMs,
    headers: {
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      clientSessionId: getClientSessionId(),
      clientName: "Agent Relay mobile",
      secure: {
        clientEphemeralPublicKey: securePairing.clientEphemeralPublicKey,
        clientNonce: securePairing.clientNonce,
        protocolVersion: 1,
      },
    }),
  }).catch((error) => {
    throw new PairingCandidateConnectionError(normalizedServerUrl, error);
  });
  const responsePayload = await response.json().catch(() => undefined);

  if (!response.ok) {
    throw new Error(
      errorMessage(responsePayload, `Agent Relay server returned ${response.status}`),
    );
  }

  const parsed = PairResponseSchema.parse(responsePayload);
  if (!parsed.approvalCode) {
    throw new Error("Pairing response did not include an approval code.");
  }

  attachApprovalCode(securePairing, parsed.approvalCode);
  handlers?.onApprovalCode?.(parsed.approvalCode, normalizedServerUrl);
  const approved = await waitForPairingApproval(normalizedServerUrl, parsed.approvalCode);
  const session = completeSecurePairing(securePairing, approved);
  saveSession(normalizedServerUrl, session.clientToken, session.clientTokenExpiresAt);
  await startPairingTrialIfNeeded();
  return { approvalCode: parsed.approvalCode, serverUrl: normalizedServerUrl };
}

async function waitForPairingApproval(serverUrl: string, approvalCode: string) {
  const deadline = Date.now() + 5 * 60 * 1000;
  while (Date.now() < deadline) {
    const response = await fetchWithNetworkContext(
      `${serverUrl}${apiPaths.pairApproval(approvalCode)}`,
      {
        headers: {
          accept: "application/json",
        },
      },
    );
    const responsePayload = await response.json().catch(() => undefined);
    if (response.status === 202) {
      await sleep(1000);
      continue;
    }
    if (!response.ok) {
      throw new Error(
        errorMessage(responsePayload, `Agent Relay server returned ${response.status}`),
      );
    }
    return PairResponseSchema.parse(responsePayload);
  }

  throw new Error("Pairing approval timed out.");
}

async function fetchWithNetworkContext(url: string, init?: NetworkRequestInit) {
  if (isLocalhostUrl(url)) {
    try {
      return await requestWithNetworkTimeout(fetch(url, init), init?.timeoutMs);
    } catch (error) {
      throw new Error(
        `Network request failed via fetch for ${url}: ${errorMessage(error, "network error")}`,
      );
    }
  }

  const useDirectFetch = shouldUseDirectFetch(url, init);
  const transport = useDirectFetch ? "dfetch" : "nitroFetch";
  try {
    if (useDirectFetch) {
      return await requestWithNetworkTimeout(dfetch(url, init), init?.timeoutMs);
    }
    return await requestWithNetworkTimeout(nitroFetch(url, init), init?.timeoutMs);
  } catch (error) {
    throw new Error(
      `Network request failed via ${transport} for ${url}: ${errorMessage(error, "network error")}`,
    );
  }
}

function shouldUseDirectFetch(url: string, init?: NetworkRequestInit) {
  if (Platform.OS !== "ios") {
    return false;
  }
  if (!isDirectFetchSupportedBody(init?.body)) {
    return false;
  }

  try {
    const host = new URL(url).hostname.toLowerCase();
    return (
      host.endsWith(".local") ||
      host.endsWith(".ts.net") ||
      host.endsWith(".beta.tailscale.net") ||
      isPrivateIPv4Host(host) ||
      isCarrierGradePrivateIPv4Host(host) ||
      isLocalIPv6Host(host)
    );
  } catch {
    return false;
  }
}

function isDirectFetchSupportedBody(body: NetworkRequestInit["body"] | undefined) {
  if (body == null || typeof body === "string") {
    return true;
  }
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    return true;
  }
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    return true;
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return true;
  }
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    return true;
  }
  return false;
}

function isLocalhostUrl(url: string) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
}

export async function refreshSession() {
  if (!storage.getString(clientTokenStorageKey)) {
    return false;
  }
  if (!shouldRefreshClientToken()) {
    return true;
  }

  const response = await fetchWithNetworkContext(
    `${getCodexRelayServerUrl()}${apiPaths.sessionRefresh}`,
    {
      method: "POST",
      headers: requestHeaders(undefined),
    },
  );
  const responsePayload = await response.json().catch(() => undefined);

  if (!response.ok) {
    if (isSessionInvalidStatus(response.status)) {
      clearInvalidClientSession(response.status);
    }
    throw new Error(
      errorMessage(responsePayload, `Agent Relay server returned ${response.status}`),
    );
  }

  const parsed = PairResponseSchema.parse(decryptResponsePayload(responsePayload));
  if (!parsed.clientToken || !parsed.clientTokenExpiresAt) {
    throw new Error("Session refresh response did not include a usable session.");
  }
  saveSession(getCodexRelayServerUrl(), parsed.clientToken, parsed.clientTokenExpiresAt);
  return true;
}

function shouldRefreshClientToken() {
  const expiresAt = storage.getString(clientTokenExpiresAtStorageKey);
  if (!expiresAt) {
    return true;
  }

  const expiresAtMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresAtMs)) {
    return true;
  }

  return expiresAtMs - Date.now() <= clientTokenRefreshLeewayMs;
}

function isSessionInvalidStatus(status: number) {
  return status === 401 || status === 403 || status === 410;
}

function parsePairingQrPayload(payload: unknown): PairingQrPayload {
  if (typeof payload !== "string" || !payload.trim()) {
    throw new PairingQrPayloadError(`Pairing QR payload was empty (${String(payload)}).`);
  }

  let parsed: URL;
  try {
    parsed = new URL(payload.trim());
  } catch {
    throw new PairingQrPayloadError("Scan the pairing QR from the Agent Relay server.");
  }
  if (parsed.protocol !== "codex-relay:" || parsed.hostname !== "pair") {
    throw new PairingQrPayloadError("Scan the pairing QR from the Agent Relay server.");
  }

  const serverUrl = parsed.searchParams.get("serverUrl");
  const serverPublicKey = parsed.searchParams.get("serverPublicKey")?.trim();
  if (!serverUrl || !serverPublicKey) {
    throw new PairingQrPayloadError("Pairing QR code is missing connection details.");
  }

  let normalizedServerUrl: string;
  try {
    normalizedServerUrl = normalizeServerUrl(serverUrl);
  } catch {
    throw new PairingQrPayloadError("Pairing QR code has an invalid server URL.");
  }

  return {
    serverPublicKey,
    serverUrl: normalizedServerUrl,
    serverUrls: parsePairingServerUrls(parsed, normalizedServerUrl),
  };
}

function parsePairingServerUrls(parsed: URL, fallbackServerUrl: string) {
  const urls = [
    fallbackServerUrl,
    ...parseCompactPairingHosts(parsed.searchParams.get("h"), fallbackServerUrl),
    ...parseCompactPairingHosts(parsed.searchParams.get("serverHosts"), fallbackServerUrl),
    ...parsePairingServerUrlsParam(parsed.searchParams.get("serverUrls")),
  ];
  return dedupeServerUrls(urls);
}

function parseCompactPairingHosts(value: string | null, fallbackServerUrl: string) {
  if (!value) {
    return [];
  }

  try {
    const fallback = new URL(fallbackServerUrl);
    const port = fallback.port ? `:${fallback.port}` : "";
    return value
      .split(",")
      .map((host) => host.trim())
      .filter(Boolean)
      .map((host) => `${fallback.protocol}//${host}${port}`);
  } catch {
    return [];
  }
}

function parsePairingServerUrlsParam(value: string | null) {
  if (!value) {
    return [];
  }

  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((url): url is string => typeof url === "string")
      : [];
  } catch {
    return [];
  }
}

function pairingCandidateFailureMessage(errors: PairingCandidateConnectionError[]) {
  const attemptedUrls = errors.map((error) => error.serverUrl).join(", ");
  return attemptedUrls
    ? `Could not reach any server URL from the pairing QR. Tried: ${attemptedUrls}. Make sure this device is on the same network or Tailscale is connected.`
    : "Could not reach the server URL from the pairing QR.";
}

export async function getStatus(): Promise<StatusResponse> {
  return request(apiPaths.status, undefined, StatusResponseSchema.parse);
}

export async function getProviderDoctor(): Promise<ProviderDoctorResponse> {
  return request(apiPaths.doctor, undefined, ProviderDoctorResponseSchema.parse);
}

export async function getVersion(): Promise<VersionResponse> {
  return request(apiPaths.version, undefined, VersionResponseSchema.parse);
}

export async function updateRuntimePreferences(
  body: UpdateRuntimePreferencesRequest,
): Promise<RuntimePreferencesResponse> {
  return request(
    apiPaths.preferences,
    {
      method: "PATCH",
      body: encryptRequestPayload(UpdateRuntimePreferencesRequestSchema.parse(body)),
    },
    RuntimePreferencesResponseSchema.parse,
  );
}

export async function getPushNotificationSettings(): Promise<PushNotificationSettingsResponse> {
  return request(
    apiPaths.pushNotifications,
    undefined,
    PushNotificationSettingsResponseSchema.parse,
  );
}

export async function registerPushNotifications(
  body: RegisterPushNotificationRequest,
): Promise<PushNotificationSettingsResponse> {
  return request(
    apiPaths.pushNotifications,
    {
      body: encryptRequestPayload(RegisterPushNotificationRequestSchema.parse(body)),
      method: "PUT",
    },
    PushNotificationSettingsResponseSchema.parse,
  );
}

export async function unregisterPushNotifications(): Promise<PushNotificationSettingsResponse> {
  return request(
    apiPaths.pushNotifications,
    { method: "DELETE" },
    PushNotificationSettingsResponseSchema.parse,
  );
}

export async function listThreads(): Promise<ListThreadsResponse> {
  return request(apiPaths.threads, undefined, ListThreadsResponseSchema.parse);
}

export async function listArchivedThreads(): Promise<ListThreadsResponse> {
  return request(apiPaths.archivedThreads, undefined, ListThreadsResponseSchema.parse);
}

export async function archiveThread(threadId: string): Promise<ArchiveThreadResponse> {
  return request(
    apiPaths.threadArchive(threadId),
    { method: "DELETE" },
    ArchiveThreadResponseSchema.parse,
  );
}

export async function forkThread(
  threadId: string,
  body: ForkThreadRequest = {},
): Promise<CreateThreadResponse> {
  return request(
    apiPaths.threadFork(threadId),
    {
      body: encryptRequestPayload(ForkThreadRequestSchema.parse(body)),
      method: "POST",
    },
    CreateThreadResponseSchema.parse,
  );
}

export async function renameThread(
  threadId: string,
  body: RenameThreadRequest,
): Promise<ThreadMutationResponse> {
  return request(
    apiPaths.threadRename(threadId),
    {
      body: encryptRequestPayload(RenameThreadRequestSchema.parse(body)),
      method: "PATCH",
    },
    ThreadMutationResponseSchema.parse,
  );
}

export async function reviewThread(
  threadId: string,
  body: ReviewThreadRequest,
): Promise<ReviewThreadResponse> {
  return request(
    apiPaths.threadReview(threadId),
    {
      body: encryptRequestPayload(ReviewThreadRequestSchema.parse(body)),
      method: "POST",
    },
    ReviewThreadResponseSchema.parse,
  );
}

export async function unarchiveThread(threadId: string): Promise<ThreadMutationResponse> {
  return request(
    apiPaths.threadUnarchive(threadId),
    { method: "POST" },
    ThreadMutationResponseSchema.parse,
  );
}

export async function deleteThreadPermanently(threadId: string): Promise<DeleteThreadResponse> {
  return request(
    apiPaths.threadPermanent(threadId),
    { method: "DELETE" },
    DeleteThreadResponseSchema.parse,
  );
}

export async function listModels(): Promise<ListModelsResponse> {
  return request(apiPaths.models, undefined, ListModelsResponseSchema.parse);
}

export async function listSkills(workspacePath?: string): Promise<ListSkillsResponse> {
  const query = workspacePath ? `?workspacePath=${encodeURIComponent(workspacePath)}` : "";
  return withTimeout(
    request(`${skillsPath}${query}`, undefined, ListSkillsResponseSchema.parse),
    skillsRequestTimeoutMs,
  );
}

export async function listCodexPlugins(input: {
  installed?: boolean;
  workspacePath?: string;
}): Promise<CodexPluginListResponse> {
  const params = new URLSearchParams();
  if (input.workspacePath) {
    params.set("workspacePath", input.workspacePath);
  }
  if (input.installed) {
    params.set("installed", "true");
  }
  const query = params.toString();
  return request(
    `${apiPaths.codexPlugins}${query ? `?${query}` : ""}`,
    undefined,
    CodexPluginListResponseSchema.parse,
  );
}

export async function installCodexPlugin(
  body: CodexPluginRequest,
): Promise<CodexPluginMutationResponse> {
  return request(
    apiPaths.codexPluginInstall,
    {
      method: "POST",
      body: encryptRequestPayload(CodexPluginRequestSchema.parse(body)),
    },
    CodexPluginMutationResponseSchema.parse,
  );
}

export async function uninstallCodexPlugin(pluginId: string): Promise<CodexPluginMutationResponse> {
  return request(
    apiPaths.codexPluginUninstall(pluginId),
    { method: "DELETE" },
    CodexPluginMutationResponseSchema.parse,
  );
}

export async function listCodexApps(): Promise<CodexAppsListResponse> {
  return request(apiPaths.codexApps, undefined, CodexAppsListResponseSchema.parse);
}

export async function listWorkspaceFiles(
  input: { directory?: string; query?: string; workspacePath?: string } = {},
): Promise<ListWorkspaceFilesResponse> {
  const params = new URLSearchParams();
  if (input.directory) {
    params.set("directory", input.directory);
  }
  if (input.query) {
    params.set("query", input.query);
  }
  if (input.workspacePath) {
    params.set("workspacePath", input.workspacePath);
  }
  const query = params.toString();
  return request(
    `${apiPaths.workspaceFiles}${query ? `?${query}` : ""}`,
    undefined,
    ListWorkspaceFilesResponseSchema.parse,
  );
}

export async function getWorkspaceFileContent(input: {
  path: string;
  workspacePath?: string;
}): Promise<WorkspaceFileContentResponse> {
  const params = new URLSearchParams();
  params.set("path", input.path);
  if (input.workspacePath) {
    params.set("workspacePath", input.workspacePath);
  }
  return request(
    `${apiPaths.workspaceFileContent}?${params.toString()}`,
    undefined,
    WorkspaceFileContentResponseSchema.parse,
  );
}

export async function updateWorkspaceFileContent(
  body: UpdateWorkspaceFileContentRequest,
): Promise<WorkspaceFileContentResponse> {
  return request(
    apiPaths.workspaceFileContent,
    {
      body: encryptRequestPayload(UpdateWorkspaceFileContentRequestSchema.parse(body)),
      method: "PUT",
    },
    WorkspaceFileContentResponseSchema.parse,
  );
}

export async function listWorkspaceDirectories(
  path?: string,
): Promise<ListWorkspaceDirectoriesResponse> {
  const query = path ? `?path=${encodeURIComponent(path)}` : "";
  return request(
    `${apiPaths.workspaceDirectories}${query}`,
    undefined,
    ListWorkspaceDirectoriesResponseSchema.parse,
  );
}

export async function getWorkspaceChanges(
  input?: WorkspaceSelectionRequest,
): Promise<WorkspaceChangesResponse> {
  const workspacePath = input?.workspacePath?.trim();
  const query = workspacePath ? `?workspacePath=${encodeURIComponent(workspacePath)}` : "";
  return request(
    `${apiPaths.workspaceChanges}${query}`,
    undefined,
    WorkspaceChangesResponseSchema.parse,
  );
}

export async function checkoutWorkspaceBranch(
  body: CheckoutWorkspaceBranchRequest,
): Promise<WorkspaceGitActionResponse> {
  return request(
    apiPaths.workspaceCheckout,
    {
      method: "POST",
      body: encryptRequestPayload(CheckoutWorkspaceBranchRequestSchema.parse(body)),
    },
    WorkspaceGitActionResponseSchema.parse,
  );
}

export async function commitPushWorkspace(
  body: CommitPushWorkspaceRequest,
): Promise<WorkspaceGitActionResponse> {
  return request(
    apiPaths.workspaceCommitPush,
    {
      method: "POST",
      body: encryptRequestPayload(CommitPushWorkspaceRequestSchema.parse(body)),
    },
    WorkspaceGitActionResponseSchema.parse,
  );
}

export async function listWorkspaceWorktrees(
  input?: WorkspaceSelectionRequest,
): Promise<ListWorkspaceWorktreesResponse> {
  return request(
    workspaceWorktreesRequestPath(input?.workspacePath, apiPaths.workspaceWorktrees),
    undefined,
    ListWorkspaceWorktreesResponseSchema.parse,
  );
}

export async function createWorkspaceWorktree(
  body: CreateWorkspaceWorktreeRequest,
): Promise<CreateWorkspaceWorktreeResponse> {
  return request(
    apiPaths.workspaceWorktrees,
    {
      method: "POST",
      body: encryptRequestPayload(CreateWorkspaceWorktreeRequestSchema.parse(body)),
    },
    CreateWorkspaceWorktreeResponseSchema.parse,
  );
}

export async function removeWorkspaceWorktree(
  body: RemoveWorkspaceWorktreeRequest,
): Promise<WorkspaceWorktreeMutationResponse> {
  return request(
    apiPaths.workspaceWorktreeRemove,
    {
      method: "POST",
      body: encryptRequestPayload(RemoveWorkspaceWorktreeRequestSchema.parse(body)),
    },
    WorkspaceWorktreeMutationResponseSchema.parse,
  );
}

export async function pruneWorkspaceWorktrees(
  body: PruneWorkspaceWorktreesRequest = {},
): Promise<WorkspaceWorktreeMutationResponse> {
  return request(
    apiPaths.workspaceWorktreesPrune,
    {
      method: "POST",
      body: encryptRequestPayload(PruneWorkspaceWorktreesRequestSchema.parse(body)),
    },
    WorkspaceWorktreeMutationResponseSchema.parse,
  );
}

export async function startWorkspaceTailscaleServe(
  body: WorkspaceTailscaleServeRequest,
): Promise<WorkspaceTailscaleServeResponse> {
  return request(
    apiPaths.workspaceTailscaleServe,
    {
      method: "POST",
      body: encryptRequestPayload(WorkspaceTailscaleServeRequestSchema.parse(body)),
    },
    WorkspaceTailscaleServeResponseSchema.parse,
  );
}

export async function createWorkspaceTerminalSession(body: {
  cols: number;
  rows: number;
  workspacePath?: string;
}): Promise<WorkspaceTerminalSessionResponse> {
  return request(
    apiPaths.workspaceTerminalSessions,
    {
      method: "POST",
      body: encryptRequestPayload(body),
    },
    WorkspaceTerminalSessionResponseSchema.parse,
  );
}

export async function readWorkspaceTerminalOutput(
  sessionId: string,
  since: number,
): Promise<WorkspaceTerminalOutputResponse> {
  return request(
    `${apiPaths.workspaceTerminalOutput(sessionId)}?since=${encodeURIComponent(String(since))}`,
    undefined,
    WorkspaceTerminalOutputResponseSchema.parse,
  );
}

export function streamWorkspaceTerminalOutput(
  sessionId: string,
  since: number,
  handlers: {
    onOutput: (response: WorkspaceTerminalOutputResponse) => void;
    onError: (error: Error) => void;
  },
) {
  const requestUrl =
    `${getCodexRelayServerUrl()}${apiPaths.workspaceTerminalOutputStream(sessionId)}` +
    `?since=${encodeURIComponent(String(since))}`;
  let closed = false;
  const dispatcher = createTerminalOutputSseDispatcher(handlers);

  function fail(error: Error) {
    if (closed) {
      return;
    }
    closed = true;
    handlers.onError(error);
  }

  dfetchStream(
    requestUrl,
    {
      method: "GET",
      headers: streamRequestHeaders({ jsonContentType: false }),
      timeoutMs: terminalStreamRequestTimeoutMs,
    },
    (text) => {
      if (closed || !dispatcher.push(text)) {
        closed = true;
      }
    },
  )
    .then((response) => {
      if (closed) {
        return;
      }
      if (!response.ok) {
        if (isSessionInvalidStatus(response.status)) {
          clearInvalidClientSession(response.status);
        }
        void response.text().then((text) => {
          let payload: unknown = text;
          try {
            payload = decryptResponsePayload(JSON.parse(text));
          } catch {}
          fail(new Error(errorMessage(payload, `Agent Relay server returned ${response.status}`)));
        });
        return;
      }
      if (!dispatcher.flush()) {
        closed = true;
      }
    })
    .catch((error: unknown) => {
      fail(new Error(errorMessage(error, "Agent Relay terminal stream failed.")));
    });

  return () => {
    closed = true;
  };
}

function createTerminalOutputSseDispatcher(handlers: {
  onOutput: (response: WorkspaceTerminalOutputResponse) => void;
  onError: (error: Error) => void;
}) {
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
        if (!dispatchTerminalOutputSseChunk(part, handlers)) {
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
      if (pendingChunk.trim() && !dispatchTerminalOutputSseChunk(pendingChunk, handlers)) {
        closed = true;
        return false;
      }
      pendingChunk = "";
      return true;
    },
  };
}

function dispatchTerminalOutputSseChunk(
  chunk: string,
  handlers: {
    onOutput: (response: WorkspaceTerminalOutputResponse) => void;
    onError: (error: Error) => void;
  },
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
    const payload = decryptResponsePayload(JSON.parse(data));
    handlers.onOutput(WorkspaceTerminalOutputResponseSchema.parse(payload));
    return true;
  } catch {
    handlers.onError(new Error("Agent Relay server returned invalid terminal output."));
    return false;
  }
}

export async function writeWorkspaceTerminalInput(sessionId: string, data: string) {
  if (!data) {
    return { ok: true };
  }
  await requestNoContent(apiPaths.workspaceTerminalInput(sessionId), {
    method: "POST",
    body: encryptRequestPayload({ data, input: data }),
  });
  return { ok: true };
}

export async function resizeWorkspaceTerminalSession(
  sessionId: string,
  size: { cols: number; rows: number },
) {
  await requestNoContent(apiPaths.workspaceTerminalResize(sessionId), {
    method: "POST",
    body: encryptRequestPayload(size),
  });
  return { ok: true };
}

export async function closeWorkspaceTerminalSession(sessionId: string) {
  await requestNoContent(apiPaths.workspaceTerminalSession(sessionId), {
    method: "DELETE",
  });
  return { ok: true };
}

async function requestNoContent(path: string, init: RequestInit) {
  const headers = requestHeaders(init.headers);
  const serverRequestUrl = `${getCodexRelayServerUrl()}${path}`;
  const response = await fetchWithNetworkContext(serverRequestUrl, {
    ...init,
    headers,
  });
  if (response.ok) {
    return;
  }

  const payload = decryptResponsePayload(await response.json().catch(() => undefined));
  if (isSessionInvalidStatus(response.status)) {
    clearInvalidClientSession(response.status);
  }
  const message = errorMessage(payload, `Agent Relay server returned ${response.status}`);
  throw new CodexRelayApiError(message, response.status, errorCode(payload));
}

export async function getRateLimits(): Promise<RateLimitsResponse> {
  return request(apiPaths.rateLimits, undefined, RateLimitsResponseSchema.parse);
}

export async function getThread(
  threadId: string,
  snapshotBarrier?: { barrierSeq: number; runtimeId: string },
): Promise<ThreadDetailWithStreamCursor> {
  const path = snapshotBarrier
    ? `${apiPaths.thread(threadId)}?syncProtocol=1&barrierSeq=${snapshotBarrier.barrierSeq}&runtimeId=${encodeURIComponent(snapshotBarrier.runtimeId)}`
    : apiPaths.thread(threadId);
  return request(path, undefined, parseThreadDetailWithStreamCursor);
}

function parseThreadDetailWithStreamCursor(payload: unknown): ThreadDetailWithStreamCursor {
  const detail = ThreadDetailResponseSchema.parse(payload);
  const metadata = streamCursorMetadata(payload);
  return {
    ...detail,
    ...(metadata.runtimeId ? { runtimeId: metadata.runtimeId } : {}),
    ...(metadata.snapshotSeq !== undefined ? { snapshotSeq: metadata.snapshotSeq } : {}),
  };
}

export async function getThreadMessageDetail(
  threadId: string,
  messageId: string,
  field: ThreadMessageDetailField,
): Promise<ThreadMessageDetailResponse> {
  return request(
    apiPaths.threadMessageDetail(threadId, messageId, field),
    undefined,
    ThreadMessageDetailResponseSchema.parse,
  );
}

export async function getThreadContextWindow(
  threadId: string,
): Promise<ThreadContextWindowResponse> {
  return request(
    apiPaths.threadContextWindow(threadId),
    undefined,
    ThreadContextWindowResponseSchema.parse,
  );
}

export async function getThreadGoal(threadId: string): Promise<ThreadGoalResponse> {
  return request(apiPaths.threadGoal(threadId), undefined, ThreadGoalResponseSchema.parse);
}

export async function updateThreadGoal(
  threadId: string,
  body: UpdateThreadGoalRequest,
): Promise<ThreadGoalResponse> {
  return request(
    apiPaths.threadGoal(threadId),
    {
      method: "POST",
      body: encryptRequestPayload(UpdateThreadGoalRequestSchema.parse(body)),
    },
    ThreadGoalResponseSchema.parse,
  );
}

export async function clearThreadGoal(threadId: string): Promise<ThreadGoalResponse> {
  return request(
    apiPaths.threadGoal(threadId),
    {
      method: "DELETE",
    },
    ThreadGoalResponseSchema.parse,
  );
}

export async function createThread(body: CreateThreadRequest): Promise<CreateThreadResponse> {
  return request(
    apiPaths.threads,
    {
      method: "POST",
      body: encryptRequestPayload(body),
    },
    CreateThreadResponseSchema.parse,
  );
}

export function streamThreadRun(
  threadId: string,
  body: StreamThreadRunRequestWithCursor,
  handlers: ThreadRunStreamHandlers,
) {
  const requestUrl = `${getCodexRelayServerUrl()}${apiPaths.threadRunStream(threadId)}`;
  const requestBody = encryptRequestPayload(body);
  if (shouldUseDirectFetch(requestUrl, { body: requestBody })) {
    return streamThreadRunWithDirectFetch(requestUrl, requestBody, handlers);
  }

  const source = new EventSource<StreamThreadRunEvent["type"]>(requestUrl, {
    method: "POST",
    headers: {
      accept: "text/event-stream",
      ...authorizationHeader(),
      "content-type": "application/json",
    },
    body: requestBody,
    pollingInterval: 0,
  });

  for (const type of threadRunStreamEventTypes) {
    source.addEventListener(type, (event) => {
      if (!event.data) {
        return;
      }

      try {
        let decodedPayload: unknown;
        const streamEvent = parseThreadRunStreamPayload(event.data, (payload) => {
          decodedPayload = decryptResponsePayload(payload);
          return decodedPayload;
        });
        handlers.onEvent(streamEvent, threadStreamEventMetadata(decodedPayload, sseEventId(event)));
      } catch {
        handlers.onError(new Error("Agent Relay server returned an invalid stream event."));
      }
    });
  }

  source.addEventListener("error", (event) => {
    const message = "message" in event ? event.message : "Agent Relay stream failed.";
    handlers.onError(new Error(message));
  });
  source.addEventListener("close", () => {
    handlers.onClose?.();
  });

  return () => {
    source.close();
  };
}

function streamThreadRunWithDirectFetch(
  requestUrl: string,
  requestBody: string,
  handlers: ThreadRunStreamHandlers,
) {
  let closed = false;
  let nextEventMetadata: ThreadStreamEventMetadata | undefined;
  const dispatcher = createThreadRunSseDispatcher(
    {
      onEvent(event) {
        const metadata = nextEventMetadata;
        nextEventMetadata = undefined;
        handlers.onEvent(event, metadata);
      },
      onError: handlers.onError,
    },
    (payload) => {
      const decodedPayload = decryptResponsePayload(payload);
      nextEventMetadata = threadStreamEventMetadata(decodedPayload);
      return decodedPayload;
    },
  );

  function close() {
    if (closed) {
      return;
    }
    closed = true;
    handlers.onClose?.();
  }

  function fail(error: Error) {
    if (closed) {
      return;
    }
    closed = true;
    handlers.onError(error);
  }

  function processText(text: string) {
    if (closed) {
      return;
    }
    if (!dispatcher.push(text)) {
      closed = true;
    }
  }

  dfetchStream(
    requestUrl,
    {
      method: "POST",
      headers: streamRequestHeaders(),
      body: requestBody,
      timeoutMs: streamRequestTimeoutMs,
    },
    processText,
  )
    .then((response) => {
      if (closed) {
        return;
      }
      if (!response.ok) {
        if (isSessionInvalidStatus(response.status)) {
          clearInvalidClientSession(response.status);
        }
        void response.text().then((text) => {
          let payload: unknown = text;
          try {
            payload = decryptResponsePayload(JSON.parse(text));
          } catch {}
          fail(new Error(errorMessage(payload, `Agent Relay server returned ${response.status}`)));
        });
        return;
      }
      if (!dispatcher.flush()) {
        closed = true;
        return;
      }
      close();
    })
    .catch((error: unknown) => {
      fail(new Error(errorMessage(error, "Agent Relay stream failed.")));
    });

  return () => {
    closed = true;
  };
}

function threadStreamEventMetadata(
  payload: unknown,
  fallbackEventId?: string,
): ThreadStreamEventMetadata | undefined {
  const metadata = streamCursorMetadata(payload);
  const eventId = metadata.eventId ?? fallbackEventId;
  if (!eventId && !metadata.runtimeId && metadata.seq === undefined) {
    return undefined;
  }
  return {
    ...(eventId ? { eventId } : {}),
    ...(metadata.runtimeId ? { runtimeId: metadata.runtimeId } : {}),
    ...(metadata.seq !== undefined ? { seq: metadata.seq } : {}),
  };
}

function streamCursorMetadata(payload: unknown) {
  const root = objectValue(payload);
  const cursor = objectValue(root?.streamCursor);
  return {
    eventId: nonEmptyString(cursor?.eventId ?? root?.eventId),
    runtimeId: nonEmptyString(cursor?.runtimeId ?? root?.runtimeId),
    seq: nonNegativeSafeInteger(cursor?.seq ?? root?.seq),
    snapshotSeq: nonNegativeSafeInteger(cursor?.snapshotSeq ?? root?.snapshotSeq),
  };
}

function sseEventId(event: unknown) {
  return nonEmptyString(objectValue(event)?.lastEventId);
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function nonEmptyString(value: unknown) {
  return typeof value === "string" && value ? value : undefined;
}

function nonNegativeSafeInteger(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function streamRequestHeaders(options: { jsonContentType?: boolean } = {}) {
  const headers = new Headers({
    accept: "text/event-stream",
  });
  if (options.jsonContentType !== false) {
    headers.set("content-type", "application/json");
  }
  const authorization = authorizationHeader().authorization;
  if (authorization) {
    headers.set("authorization", authorization);
  }
  return headers;
}

export async function runThread(
  threadId: string,
  body: RunThreadRequest,
): Promise<RunThreadResponse> {
  return request(
    apiPaths.threadRuns(threadId),
    {
      method: "POST",
      body: encryptRequestPayload(body),
    },
    RunThreadResponseSchema.parse,
  );
}

export async function uploadImageAttachments(
  images: Array<{ mimeType?: string; name?: string; uri: string }>,
): Promise<ImageAttachmentUploadResponse> {
  const formData = new FormData();
  images.forEach((image, index) => {
    formData.append("images", {
      name: image.name ?? `image-${index + 1}.jpg`,
      type: image.mimeType ?? "image/jpeg",
      uri: image.uri,
    } as never);
  });

  return request(
    apiPaths.imageAttachments,
    {
      method: "POST",
      body: formData as never,
    },
    ImageAttachmentUploadResponseSchema.parse,
    { jsonContentType: false },
  );
}

export async function uploadFileAttachments(
  files: Array<{ mimeType?: string; name: string; uri: string }>,
): Promise<FileAttachmentUploadResponse> {
  const formData = new FormData();
  files.forEach((file) => {
    formData.append("files", {
      name: file.name,
      type: file.mimeType ?? "application/octet-stream",
      uri: file.uri,
    } as never);
  });

  return request(
    apiPaths.fileAttachments,
    {
      method: "POST",
      body: formData as never,
    },
    FileAttachmentUploadResponseSchema.parse,
    { jsonContentType: false },
  );
}

export async function submitThreadInput(
  threadId: string,
  body: ThreadInputRequest,
): Promise<SubmitThreadInputResponse> {
  return request(
    apiPaths.threadInput(threadId),
    {
      method: "POST",
      body: encryptRequestPayload(body),
    },
    SubmitThreadInputResponseSchema.parse,
  );
}

export async function heartbeatThreadPresence(
  threadId: string,
  body: ThreadPresenceHeartbeatRequest,
): Promise<ThreadPresenceResponse> {
  return request(
    threadPresencePath(threadId),
    {
      method: "POST",
      body: encryptRequestPayload(body),
    },
    parseThreadPresenceResponse,
  );
}

export async function getThreadPresence(threadId: string): Promise<ThreadPresenceResponse> {
  return request(threadPresencePath(threadId), undefined, parseThreadPresenceResponse);
}

export async function clearThreadPresence(
  threadId: string,
  clientId = getClientSessionId(),
): Promise<ThreadPresenceResponse> {
  return request(
    threadPresencePath(threadId),
    {
      method: "DELETE",
      body: encryptRequestPayload({ clientId }),
    },
    parseThreadPresenceResponse,
  );
}

export async function interruptThreadRun(threadId: string) {
  return request(
    apiPaths.threadRunInterrupt(threadId),
    {
      method: "POST",
    },
    InterruptThreadRunResponseSchema.parse,
  );
}

export async function listQueuedThreadInputs(
  threadId: string,
): Promise<ListQueuedThreadInputsResponse> {
  return request(
    apiPaths.threadInput(threadId),
    undefined,
    ListQueuedThreadInputsResponseSchema.parse,
  );
}

export async function removeQueuedThreadInput(
  threadId: string,
  inputId: string,
): Promise<QueuedThreadInputActionResponse> {
  return request(
    apiPaths.threadQueuedInput(threadId, inputId),
    {
      method: "DELETE",
    },
    QueuedThreadInputActionResponseSchema.parse,
  );
}

export async function steerQueuedThreadInput(
  threadId: string,
  inputId: string,
): Promise<QueuedThreadInputActionResponse> {
  return request(
    apiPaths.threadQueuedInputSteer(threadId, inputId),
    {
      method: "POST",
    },
    QueuedThreadInputActionResponseSchema.parse,
  );
}

export async function resolveApproval(
  approvalId: string,
  body: ResolveApprovalRequest,
): Promise<ResolveApprovalResponse> {
  try {
    return await request(
      apiPaths.approval(approvalId),
      {
        method: "POST",
        body: encryptRequestPayload(body),
      },
      ResolveApprovalResponseSchema.parse,
    );
  } catch (error) {
    if (isResolvedApprovalRace(error)) {
      return ResolveApprovalResponseSchema.parse({ ok: true });
    }
    throw error;
  }
}

async function request<T>(
  path: string,
  init: RequestInit | undefined,
  parse: (payload: unknown) => T,
  options?: { jsonContentType?: boolean },
) {
  const headers = requestHeaders(init?.headers, options);
  const serverRequestUrl = `${getCodexRelayServerUrl()}${path}`;
  const response = await fetchWithNetworkContext(serverRequestUrl, {
    ...init,
    headers,
  });
  const payload = decryptResponsePayload(await response.json().catch(() => undefined));

  if (!response.ok) {
    if (isSessionInvalidStatus(response.status)) {
      clearInvalidClientSession(response.status);
    }
    const message = errorMessage(payload, `Agent Relay server returned ${response.status}`);
    throw new CodexRelayApiError(message, response.status, errorCode(payload));
  }

  return parse(payload);
}

function requestHeaders(
  initHeaders: HeadersInit | undefined,
  options: { jsonContentType?: boolean } = {},
) {
  const headers = new Headers({
    accept: "application/json",
  });
  if (options.jsonContentType !== false) {
    headers.set("content-type", "application/json");
  }
  for (const [key, value] of new Headers(initHeaders)) {
    headers.set(key, value);
  }

  const clientToken = storage.getString(clientTokenStorageKey);
  if (clientToken && !headers.has("authorization")) {
    headers.set("authorization", `Bearer ${clientToken}`);
  }
  if (!headers.has("x-codex-relay-client-session-id")) {
    headers.set("x-codex-relay-client-session-id", getClientSessionId());
  }

  return headers;
}

function saveSession(serverUrl: string, clientToken: string, clientTokenExpiresAt: string) {
  setCodexRelayServerUrl(serverUrl);
  storage.set(clientTokenStorageKey, clientToken);
  storage.set(clientTokenExpiresAtStorageKey, clientTokenExpiresAt);
}

export function getClientSessionId() {
  const existing = storage.getString(clientSessionIdStorageKey);
  if (existing) {
    return existing;
  }

  const next = createClientUserMessageId();
  storage.set(clientSessionIdStorageKey, next);
  return next;
}

function threadPresencePath(threadId: string) {
  return `/v1/threads/${encodeURIComponent(threadId)}/presence`;
}

function authorizationHeader() {
  const clientToken = storage.getString(clientTokenStorageKey);
  return clientToken ? { authorization: `Bearer ${clientToken}` } : {};
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(payload: unknown, fallback: string) {
  return payload &&
    typeof payload === "object" &&
    "error" in payload &&
    payload.error &&
    typeof payload.error === "object" &&
    "message" in payload.error
    ? String(payload.error.message)
    : fallback;
}

function errorCode(payload: unknown) {
  return payload &&
    typeof payload === "object" &&
    "error" in payload &&
    payload.error &&
    typeof payload.error === "object" &&
    "code" in payload.error
    ? String(payload.error.code)
    : undefined;
}

function isResolvedApprovalRace(error: unknown) {
  return (
    error instanceof CodexRelayApiError &&
    error.status === 404 &&
    error.code === "not_found" &&
    error.message.includes("no longer pending")
  );
}
