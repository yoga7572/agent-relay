import type {
  AgentProviderName,
  ChatMessageKind,
  ChatMessageRole,
  ChatMessageState,
  ThreadSummary,
} from "../api-schema.js";

/** Providers other than the built-in Codex paths. */
export type ExternalAgentProviderName = Exclude<AgentProviderName, "codex">;
export type ProviderApprovalDecision = "approve" | "approve-for-session" | "deny" | "cancel";

/**
 * Normalized events emitted by an agent provider while a turn is running.
 * The HTTP layer translates these into relay SSE events + chat messages so
 * every provider reuses the exact contract the mobile app already renders.
 */
export type ProviderTurnEvent =
  | { type: "native.id"; nativeThreadId: string }
  | { type: "assistant.delta"; text: string }
  | { type: "reasoning.delta"; text: string }
  | {
      type: "status.message";
      role: "tool" | "status";
      kind?: string;
      content: string;
      details?: Record<string, unknown>;
    }
  | {
      type: "approval.request";
      approvalId: string;
      content: string;
      details: Record<string, unknown>;
      resolve: (decision: ProviderApprovalDecision, answers?: string[]) => void;
    }
  | {
      type: "input.request";
      requestId: string;
      questions: Array<{
        id: string;
        header?: string;
        question: string;
        options?: Array<{ label: string; description?: string }>;
      }>;
      resolve: (decision: ProviderApprovalDecision, answers?: string[]) => void;
    }
  | { type: "turn.completed"; result: string }
  | { type: "turn.failed"; error: string };

export type ProviderTurnEmit = (event: ProviderTurnEvent) => void;

export type ProviderTranscriptMessage = {
  role: ChatMessageRole;
  content: string;
  createdAt?: string;
  details?: Record<string, unknown>;
  kind?: ChatMessageKind;
  state?: ChatMessageState;
};

export type ProviderThreadHistory = {
  messages: ProviderTranscriptMessage[];
};

export type ProviderWatchInput = {
  nativeThreadId: string;
  emit: (message: ProviderTranscriptMessage) => void;
};

/**
 * Editor-side lifecycle event forwarded from an official hook integration
 * (e.g. Cursor hooks.json). Field names follow the provider's own payload.
 */
export type ProviderHookEvent = {
  hookEventName: string;
  nativeThreadId: string;
  transcriptPath?: string;
  workspaceRoots?: string[];
  /** Event body text (e.g. afterAgentThought / afterAgentResponse payloads). */
  text?: string;
};

export type ProviderRunInput = {
  /** Native provider thread id (no relay prefix). Empty string for a brand-new thread. */
  nativeThreadId: string;
  prompt: string;
  workspacePath: string;
  model?: string;
  emit: ProviderTurnEmit;
};

export interface AgentProvider {
  readonly name: ExternalAgentProviderName;
  /** Native-id threads discovered from provider-local session storage. */
  listThreads(limit?: number): Promise<ThreadSummary[]>;
  /** Replay persisted history for a native thread, or undefined when unknown. */
  readThreadHistory(nativeThreadId: string): Promise<ProviderThreadHistory | undefined>;
  /**
   * Passively mirror messages appended by a provider-owned desktop client.
   * Returns a disposer, or undefined when the provider cannot attach live.
   */
  watchThread?(input: ProviderWatchInput): Promise<(() => void) | undefined>;
  /** Ingest an editor lifecycle event forwarded from an official hook. */
  notifyHookEvent?(event: ProviderHookEvent): void;
  /** Whether an editor-side agent loop is currently active for this thread. */
  isThreadActive?(nativeThreadId: string): boolean;
  /** Run one turn; resolves after turn.completed / turn.failed has been emitted. */
  runTurn(input: ProviderRunInput): Promise<void>;
  /** Best-effort interrupt of the running turn for the native thread. */
  interrupt(nativeThreadId: string): Promise<boolean>;
  /** Terminate all child processes. */
  shutdown(): Promise<void>;
}

const PREFIX_SEPARATOR = ":";

export function prefixedThreadId(provider: ExternalAgentProviderName, nativeId: string) {
  return `${provider}${PREFIX_SEPARATOR}${nativeId}`;
}

export function parsePrefixedThreadId(
  threadId: string,
): { provider: ExternalAgentProviderName; nativeId: string } | undefined {
  const separator = threadId.indexOf(PREFIX_SEPARATOR);
  if (separator <= 0) {
    return undefined;
  }
  const provider = threadId.slice(0, separator);
  if (provider !== "claude" && provider !== "cursor") {
    return undefined;
  }
  const nativeId = threadId.slice(separator + 1);
  if (!nativeId) {
    return undefined;
  }
  return { provider, nativeId };
}
