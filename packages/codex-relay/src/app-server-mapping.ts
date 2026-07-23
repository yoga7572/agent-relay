/**
 * Pure mapping between Codex app-server protocol shapes and the relay's
 * mobile-facing chat schema: threads, items, models, rate limits, status
 * normalization, and structured stream messages. No route or store state.
 */
import { basename } from "node:path";
import { z } from "zod";

import {
  ApprovalModeSchema,
  ChatMessageSchema,
  promptMarkdownWithSkills,
  ReasoningEffortSchema,
  SandboxModeSchema,
  ThreadCollaborationModeSchema,
  ThreadGoalSchema,
  ThreadGoalStatusSchema,
  ThreadSummarySchema,
  type ChatMessage,
  type ThreadGoal,
  type ThreadSummary,
} from "./api-schema.js";
import type {
  AppServerModel,
  AppServerRateLimits,
  AppServerThread,
  AppServerThreadGoal,
  AppServerThreadItem,
  AppServerTurn,
  AppServerUserInput,
} from "./app-server.js";
import {
  agentMessageParts,
  compactStringList,
  largeTextPreview,
  localImageAttachmentDetails,
  materializeDataUriImage,
  preview,
  summarizeFileChanges,
} from "./message-content.js";
import {
  fileChangePatch,
  firstNumber,
  firstString,
  normalizeFileChanges,
  stringArray,
} from "./workspace-ops.js";

type ThreadMetadata = ThreadSummary;

export const defaultCodexModel = "gpt-5.5";
export function appServerUserMessageText(
  item: Extract<AppServerThreadItem, { type: "userMessage" }>,
) {
  const skills = appServerUserMessageSkills(item);
  const text = item.content
    .map((content) => {
      switch (content.type) {
        case "text":
          return content.text;
        case "image":
        case "localImage":
        case "document":
        case "file":
        case "localFile":
        case "mention":
        case "skill":
          return "";
      }
    })
    .filter(Boolean)
    .join("\n\n");
  return promptMarkdownWithSkills(promptWithAppServerImageReferences(text, item.content), skills);
}

export function appServerUserMessageDetails(
  item: Extract<AppServerThreadItem, { type: "userMessage" }>,
) {
  const attachments: AppServerUserAttachmentDetail[] = item.content.flatMap(
    (content): AppServerUserAttachmentDetail[] => {
      switch (content.type) {
        case "image":
          if (content.url.startsWith("data:image/")) {
            const materialized = materializeDataUriImage(content.url);
            return materialized ? [materialized] : [];
          }
          return [
            {
              url: content.url,
              type: "image" as const,
            },
          ];
        case "localImage":
          return localImageAttachmentDetails(content.path);
        case "document":
        case "file":
        case "localFile":
          return appServerDocumentAttachmentDetails(content);
        default:
          return [];
      }
    },
  );
  return attachments.length > 0 ? { attachments } : undefined;
}

type AppServerUserAttachmentDetail = {
  mimeType?: string;
  name?: string;
  path?: string;
  type: "document" | "image";
  url?: string;
};

export function appServerAgentMessageParts(
  item: Extract<AppServerThreadItem, { type: "agentMessage" }>,
) {
  return agentMessageParts(item.text);
}

export function appServerDocumentAttachmentDetails(
  input: Extract<AppServerUserInput, { type: "document" | "file" | "localFile" }>,
): AppServerUserAttachmentDetail[] {
  const reference = input.path ?? input.url;
  if (!reference) {
    return [];
  }

  return [
    {
      mimeType: input.mimeType,
      name: input.name ?? basename(reference),
      path: input.path,
      type: "document" as const,
      url: input.url,
    },
  ];
}

export function appServerUserMessageSkills(
  item: Extract<AppServerThreadItem, { type: "userMessage" }>,
) {
  return item.content.filter(isAppServerSkillInput).map(({ name, path }) => ({
    name,
    path,
  }));
}

export function isAppServerSkillInput(
  input: AppServerUserInput,
): input is Extract<AppServerUserInput, { type: "skill" }> {
  return input.type === "skill";
}

export function mapAppServerThread(
  thread: AppServerThread,
  fallbackMessageCount?: number,
): ThreadMetadata {
  const createdAt = fromUnixSeconds(thread.createdAt);
  const updatedAt = fromUnixSeconds(thread.updatedAt);
  const messageCount = Math.max(
    thread.turns ? countThreadMessages(thread) : 0,
    fallbackMessageCount ?? 0,
  );
  const mappedState = mapAppServerThreadState(thread.status, thread.turns);
  return ThreadSummarySchema.parse({
    id: thread.id,
    title: thread.name ?? preview(thread.preview || "Untitled thread"),
    createdAt,
    updatedAt,
    state: mappedState,
    cwd: String(thread.cwd),
    source: thread.source,
    messageCount,
    lastMessagePreview: thread.preview ? preview(thread.preview) : undefined,
    lastActivityAt: updatedAt,
  });
}

export function appServerThreadSettingsMetadata(value: unknown): Partial<ThreadSummary> {
  const settings = objectRecord(value);
  if (!settings) {
    return {};
  }

  const rawApprovalPolicy = firstString(settings, ["approvalPolicy"]);
  const approvalPolicy = ApprovalModeSchema.safeParse(
    rawApprovalPolicy === "untrusted" ? "on-failure" : rawApprovalPolicy,
  );
  const sandboxPolicy = objectRecord(settings.sandboxPolicy);
  const sandboxMode = SandboxModeSchema.safeParse(
    sandboxPolicy?.type === "dangerFullAccess"
      ? "danger-full-access"
      : sandboxPolicy?.type === "workspaceWrite"
        ? "workspace-write"
        : sandboxPolicy?.type === "readOnly"
          ? "read-only"
          : undefined,
  );
  const collaborationMode = ThreadCollaborationModeSchema.safeParse(
    firstString(objectRecord(settings.collaborationMode), ["mode"]),
  );
  const runtimeMode =
    approvalPolicy.success && sandboxMode.success
      ? approvalPolicy.data === "never" && sandboxMode.data === "danger-full-access"
        ? "full-access"
        : approvalPolicy.data === "on-failure" && sandboxMode.data === "workspace-write"
          ? "auto"
          : approvalPolicy.data === "on-request" && sandboxMode.data === "workspace-write"
            ? "on-request"
            : undefined
      : undefined;
  const effort = firstString(settings, ["effort"]);
  const model = firstString(settings, ["model"]);
  const serviceTier = firstString(settings, ["serviceTier"]);

  return {
    ...(approvalPolicy.success ? { approvalPolicy: approvalPolicy.data } : {}),
    ...(collaborationMode.success ? { collaborationMode: collaborationMode.data } : {}),
    ...(model ? { model } : {}),
    ...(runtimeMode ? { runtimeMode } : {}),
    ...(sandboxMode.success ? { sandboxMode: sandboxMode.data } : {}),
    ...(settings.effort === null ? { reasoningEffort: undefined } : {}),
    ...(effort ? { reasoningEffort: effort } : {}),
    ...(settings.serviceTier === null ? { serviceTier: undefined } : {}),
    ...(serviceTier ? { serviceTier } : {}),
  };
}

export function mapAppServerThreadGoal(goal: AppServerThreadGoal | null): ThreadGoal | null {
  if (!goal) {
    return null;
  }
  return ThreadGoalSchema.parse({
    ...goal,
    createdAt: fromUnixSeconds(goal.createdAt),
    updatedAt: fromUnixSeconds(goal.updatedAt),
  });
}

export function appServerThreadGoalFromParams(params: Record<string, unknown> | undefined) {
  const parsed = AppServerThreadGoalPayloadSchema.safeParse(params?.goal);
  return parsed.success ? parsed.data : null;
}

export function mapAppServerMessages(thread: AppServerThread): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (const turn of thread.turns ?? []) {
    for (const item of turn.items ?? []) {
      const message = mapAppServerItem(thread.id, turn, item);
      if (message) {
        messages.push(message);
      }
    }
  }
  return messages;
}

export function mapAppServerItem(threadId: string, turn: AppServerTurn, item: AppServerThreadItem) {
  const timestamp = fromUnixSeconds(turn.startedAt ?? turn.completedAt ?? Date.now() / 1000);
  const base = {
    id: item.id,
    threadId,
    createdAt: timestamp,
    updatedAt: turn.completedAt ? fromUnixSeconds(turn.completedAt) : timestamp,
    turnId: turn.id,
    state: "completed" as const,
  };

  switch (item.type) {
    case "userMessage": {
      const userItem = item as Extract<AppServerThreadItem, { type: "userMessage" }>;
      return ChatMessageSchema.parse({
        ...base,
        role: "user",
        content: appServerUserMessageText(userItem),
        details: appServerUserMessageDetails(userItem),
      });
    }
    case "agentMessage": {
      const agentItem = item as Extract<AppServerThreadItem, { type: "agentMessage" }>;
      const planContent = proposedPlanContent(agentItem.text);
      const messageParts = appServerAgentMessageParts(agentItem);
      return ChatMessageSchema.parse({
        ...base,
        role: "assistant",
        kind: planContent ? "plan" : undefined,
        content: planContent ?? messageParts.content,
        details: planContent ? { raw: agentItem.text } : messageParts.details,
      });
    }
    case "reasoning": {
      const reasoningItem = item as Extract<AppServerThreadItem, { type: "reasoning" }>;
      const summary = compactStringList(reasoningItem.summary);
      const content = compactStringList(reasoningItem.content);
      const text = [...summary, ...content].join("\n\n") || "Reasoning";
      return ChatMessageSchema.parse({
        ...base,
        role: "reasoning",
        kind: "thinking",
        content: text,
        details: { summary, content },
      });
    }
    case "commandExecution": {
      const commandItem = item as Extract<AppServerThreadItem, { type: "commandExecution" }>;
      const outputPreview = largeTextPreview(commandItem.aggregatedOutput);
      return ChatMessageSchema.parse({
        ...base,
        role: "tool",
        kind: "commandExecution",
        content: commandItem.command,
        details: {
          command: commandItem.command,
          cwd: commandItem.cwd ?? undefined,
          exitCode: commandItem.exitCode ?? undefined,
          output: outputPreview?.text,
          outputOriginalLength: outputPreview?.originalLength,
          outputTruncated: outputPreview?.truncated,
          status: commandItem.status ?? undefined,
        },
      });
    }
    case "fileChange": {
      const fileItem = item as Extract<AppServerThreadItem, { type: "fileChange" }>;
      const changes = normalizeFileChanges(fileItem.changes ?? []);
      const patchPreview = largeTextPreview(fileItem.patch ?? fileChangePatch(changes));
      return ChatMessageSchema.parse({
        ...base,
        role: "tool",
        kind: "fileChange",
        content: summarizeFileChanges(changes),
        details: {
          changes,
          patch: patchPreview?.text,
          patchOriginalLength: patchPreview?.originalLength,
          patchTruncated: patchPreview?.truncated,
        },
      });
    }
    case "mcpToolCall": {
      const toolItem = item as Extract<AppServerThreadItem, { type: "mcpToolCall" }>;
      return ChatMessageSchema.parse({
        ...base,
        role: "tool",
        kind: "toolActivity",
        content: `${toolItem.server}.${toolItem.tool}`,
        details: {
          server: toolItem.server,
          status: toolItem.status ?? undefined,
          tool: toolItem.tool,
        },
      });
    }
    case "collabAgentToolCall": {
      const collabItem = item as Extract<AppServerThreadItem, { type: "collabAgentToolCall" }>;
      return ChatMessageSchema.parse({
        ...base,
        role: "tool",
        kind: "subagentAction",
        content: appServerCollabAgentToolCallContent(collabItem),
        details: {
          type: collabItem.type,
          tool: collabItem.tool,
          status: collabItem.status,
          senderThreadId: collabItem.senderThreadId,
          receiverThreadIds: collabItem.receiverThreadIds,
          prompt: collabItem.prompt ?? undefined,
          model: collabItem.model ?? undefined,
          reasoningEffort: collabItem.reasoningEffort ?? undefined,
          agentsStates: collabItem.agentsStates,
        },
      });
    }
    case "subAgentActivity": {
      const activityItem = item as Extract<AppServerThreadItem, { type: "subAgentActivity" }>;
      return ChatMessageSchema.parse({
        ...base,
        role: "status",
        kind: "subagentAction",
        content: `${activityItem.agentPath || activityItem.agentThreadId} ${activityItem.kind}`,
        details: {
          type: activityItem.type,
          activityKind: activityItem.kind,
          agentThreadId: activityItem.agentThreadId,
          agentPath: activityItem.agentPath,
        },
      });
    }
    case "webSearch": {
      const searchItem = item as Extract<AppServerThreadItem, { type: "webSearch" }>;
      return ChatMessageSchema.parse({
        ...base,
        role: "tool",
        kind: "webSearch",
        content: searchItem.query,
        details: { query: searchItem.query, status: searchItem.status ?? undefined },
      });
    }
    default:
      return mapUnknownAppServerItem(threadId, turn, item);
  }
}

export function appServerCollabAgentToolCallContent(
  item: Extract<AppServerThreadItem, { type: "collabAgentToolCall" }>,
) {
  const targetCount = item.receiverThreadIds.length;
  const target = targetCount === 1 ? "subagent" : `${targetCount} subagents`;
  switch (item.tool) {
    case "spawnAgent":
      return targetCount > 0 ? `Spawned ${target}` : "Spawned subagent";
    case "sendInput":
      return `Sent input to ${target}`;
    case "resumeAgent":
      return `Resumed ${target}`;
    case "wait":
      return targetCount > 0 ? `Waited for ${target}` : "Waited for subagents";
    case "closeAgent":
      return `Closed ${target}`;
  }
}

export function mapUnknownAppServerItem(
  threadId: string,
  turn: AppServerTurn,
  item: AppServerThreadItem,
) {
  const timestamp = fromUnixSeconds(turn.startedAt ?? turn.completedAt ?? Date.now() / 1000);
  const type = "type" in item ? String(item.type) : "unknown";
  const kind = kindFromProtocolType(type) ?? "unknown";
  const record = item as Record<string, unknown>;
  const content = kind === "plan" ? (planContentFromRecord(record) ?? type) : type;
  return ChatMessageSchema.parse({
    id: item.id,
    threadId,
    role: "status",
    kind,
    content,
    createdAt: timestamp,
    updatedAt: turn.completedAt ? fromUnixSeconds(turn.completedAt) : timestamp,
    turnId: turn.id,
    state: "completed",
    details: kind === "plan" ? planDetailsFromRecord(record) : { type },
  });
}

export function appServerTurnShell(turnId: string | undefined): AppServerTurn {
  return {
    id: turnId ?? "turn-live",
    items: [],
    status: "running",
    startedAt: Date.now() / 1000,
    completedAt: null,
  };
}

export function mapAppServerModel(model: AppServerModel) {
  const reasoningEffortOptions =
    model.supportedReasoningEfforts?.flatMap((effort) => {
      const parsed = ReasoningEffortSchema.safeParse(effort.reasoningEffort);
      return parsed.success
        ? [{ reasoningEffort: parsed.data, description: effort.description }]
        : [];
    }) ?? [];
  const defaultReasoningEffort = ReasoningEffortSchema.safeParse(model.defaultReasoningEffort);
  const serviceTiers =
    model.serviceTiers ??
    model.additionalSpeedTiers?.map((tier) => ({
      id: tier,
      name: tier === "fast" ? "Fast" : tier,
      description: undefined,
    })) ??
    [];
  return {
    id: model.id,
    model: model.model,
    provider: "codex" as const,
    displayName: model.displayName,
    description: model.description,
    isDefault: Boolean(model.isDefault),
    defaultReasoningEffort: defaultReasoningEffort.success
      ? defaultReasoningEffort.data
      : undefined,
    supportedReasoningEfforts: reasoningEffortOptions.map((effort) => effort.reasoningEffort),
    reasoningEffortOptions,
    serviceTiers,
  };
}

export function externalProviderModels() {
  return [
    {
      id: "claude:fable",
      model: "fable",
      provider: "claude" as const,
      displayName: "Claude Fable",
      description: "Latest Claude Fable model",
      isDefault: true,
    },
    {
      id: "claude:opus",
      model: "opus",
      provider: "claude" as const,
      displayName: "Claude Opus",
      description: "Claude Opus alias from the local Claude Code CLI",
    },
    {
      id: "claude:sonnet",
      model: "sonnet",
      provider: "claude" as const,
      displayName: "Claude Sonnet",
      description: "Claude Sonnet alias from the local Claude Code CLI",
    },
    {
      id: "claude:haiku",
      model: "haiku",
      provider: "claude" as const,
      displayName: "Claude Haiku",
      description: "Claude Haiku alias from the local Claude Code CLI",
    },
    {
      id: "cursor:gpt-5.6-sol-max",
      model: "gpt-5.6-sol-max",
      provider: "cursor" as const,
      displayName: "GPT-5.6 Sol 1M Max",
      description: "Cursor GPT-5.6 Sol with maximum context and reasoning",
      isDefault: true,
    },
    {
      id: "cursor:composer-2.5-fast",
      model: "composer-2.5-fast",
      provider: "cursor" as const,
      displayName: "Composer 2.5 Fast",
      description: "Cursor Composer fast model",
    },
    {
      id: "cursor:claude-fable-5-thinking-max",
      model: "claude-fable-5-thinking-max",
      provider: "cursor" as const,
      displayName: "Claude Fable 5 Thinking Max",
      description: "Claude Fable through Cursor",
    },
  ];
}

export function normalizeRateLimitBuckets(rateLimits: AppServerRateLimits) {
  const keyed = objectRecord(rateLimits.rateLimitsByLimitId);
  if (keyed) {
    return Object.values(keyed).flatMap((value) => {
      const bucket = normalizeRateLimitBucket(value);
      return bucket ? [bucket] : [];
    });
  }

  const bucket = normalizeRateLimitBucket(rateLimits.rateLimits);
  return bucket ? [bucket] : [];
}

export function normalizeRateLimitBucket(value: unknown) {
  const record = objectRecord(value);
  if (!record) {
    return undefined;
  }

  const limitId = firstString(record, ["limitId", "limit_id", "id"]);
  if (!limitId) {
    return undefined;
  }

  return {
    limitId,
    limitName: firstString(record, ["limitName", "limit_name", "name"]) ?? null,
    planType: firstString(record, ["planType", "plan_type"]) ?? null,
    primary: normalizeRateLimitWindow(record.primary),
    secondary: normalizeRateLimitWindow(record.secondary),
    rateLimitReachedType:
      firstString(record, ["rateLimitReachedType", "rate_limit_reached_type"]) ?? null,
  };
}

export function normalizeRateLimitWindow(value: unknown) {
  const record = objectRecord(value);
  if (!record) {
    return null;
  }

  const usedPercent = firstNumber(record, ["usedPercent", "used_percent"]);
  if (usedPercent === undefined) {
    return null;
  }

  return {
    usedPercent: Math.max(0, Math.min(100, Math.round(usedPercent))),
    windowDurationMins: firstNumber(record, ["windowDurationMins", "window_duration_mins"]) ?? null,
    resetsAt: firstNumber(record, ["resetsAt", "resets_at"]) ?? null,
  };
}

export function objectRecord(value: unknown) {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

export function fallbackModels(): AppServerModel[] {
  return [
    {
      id: defaultCodexModel,
      model: defaultCodexModel,
      displayName: "GPT-5.5",
      description: "Default Codex model",
      isDefault: true,
      defaultReasoningEffort: "medium",
      supportedReasoningEfforts: [
        { reasoningEffort: "low" },
        { reasoningEffort: "medium" },
        { reasoningEffort: "high" },
        { reasoningEffort: "xhigh" },
      ],
      additionalSpeedTiers: ["fast"],
      serviceTiers: [
        {
          id: "priority",
          name: "Fast",
          description: "1.5x speed, increased usage",
        },
      ],
    },
  ];
}

export function mapAppServerThreadState(status: unknown, turns?: AppServerTurn[]) {
  if (turns?.some(isAppServerTurnRunning)) {
    return "running";
  }
  return mapAppServerThreadStatusState(status);
}

export function isAppServerTurnRunning(turn: AppServerTurn) {
  if (turn.completedAt !== null && turn.completedAt !== undefined) {
    return false;
  }
  return mapAppServerTurnStatusState(turn.status) === "running";
}

export function mapAppServerThreadStatusState(status: unknown) {
  const statusType = appServerStatusType(status);
  if (!statusType) {
    return "idle";
  }
  if (["failed", "systemerror", "error"].includes(statusType)) {
    return "failed";
  }
  if (["completed", "complete", "done"].includes(statusType)) {
    return "completed";
  }
  if (["idle", "notloaded", "notstarted"].includes(statusType)) {
    return "idle";
  }
  if (["active", "running", "inprogress", "processing"].includes(statusType)) {
    return "running";
  }
  return "idle";
}

export function mapAppServerTurnStatusState(status: unknown) {
  const statusType = appServerStatusType(status);
  if (!statusType) {
    return "idle";
  }
  if (["failed", "systemerror", "error"].includes(statusType)) {
    return "failed";
  }
  if (["completed", "complete", "done"].includes(statusType)) {
    return "completed";
  }
  if (["idle", "notloaded", "notstarted"].includes(statusType)) {
    return "idle";
  }
  return "running";
}

export function appServerStatusType(status: unknown) {
  if (typeof status === "string") {
    return normalizeAppServerStatus(status);
  }
  if (status && typeof status === "object" && "type" in status) {
    return normalizeAppServerStatus(String(status.type));
  }
  return undefined;
}

export function normalizeAppServerStatus(status: string) {
  return status.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function countThreadMessages(thread: AppServerThread) {
  return (
    thread.turns?.reduce(
      (count, turn) =>
        count +
        turn.items.filter((item) => item.type === "userMessage" || item.type === "agentMessage")
          .length,
      0,
    ) ?? 0
  );
}

export function fromUnixSeconds(value: number) {
  return new Date(value * 1000).toISOString();
}

export function structuredStreamMessage(
  role: "reasoning" | "tool" | "status",
  event: unknown,
  fallbackContent: string,
): Pick<ChatMessage, "content" | "details" | "kind"> {
  const item = eventItem(event);
  const type = item?.type ? String(item.type) : undefined;

  if (role === "reasoning") {
    const summary = stringArray(item?.summary);
    const content = stringArray(item?.content);
    return {
      kind: "thinking",
      content: [...summary, ...content].join("\n\n") || fallbackContent,
      details: { content, summary, type },
    };
  }

  switch (type) {
    case "command_execution": {
      const command = firstString(item, ["command", "cmd"]) ?? fallbackContent;
      return {
        kind: "commandExecution",
        content: command,
        details: {
          command,
          cwd: firstString(item, ["cwd", "working_directory"]),
          exitCode: firstNumber(item, ["exit_code", "exitCode"]),
          output: firstString(item, ["aggregated_output", "aggregatedOutput", "output"]),
          status: firstString(item, ["status"]),
          type,
        },
      };
    }
    case "file_change": {
      const changes = Array.isArray(item?.changes) ? item.changes : [];
      return {
        kind: "fileChange",
        content: summarizeFileChanges(normalizeFileChanges(changes)),
        details: { changes, patch: firstString(item, ["patch"]), type },
      };
    }
    case "mcp_tool_call":
      return {
        kind: "toolActivity",
        content:
          [firstString(item, ["server"]), firstString(item, ["tool", "name"])]
            .filter(Boolean)
            .join(".") || fallbackContent,
        details: {
          server: firstString(item, ["server"]),
          status: firstString(item, ["status"]),
          tool: firstString(item, ["tool", "name"]),
          type,
        },
      };
    case "web_search":
      return {
        kind: "webSearch",
        content: firstString(item, ["query"]) ?? fallbackContent,
        details: {
          query: firstString(item, ["query"]),
          status: firstString(item, ["status"]),
          type,
        },
      };
    default:
      return {
        kind: kindFromProtocolType(type) ?? (role === "tool" ? "toolActivity" : "unknown"),
        content: fallbackContent,
        details: { type },
      };
  }
}

export function isApprovalServerRequest(method: string) {
  return (
    method === "item/commandExecution/requestApproval" ||
    method === "item/fileChange/requestApproval" ||
    method === "item/permissions/requestApproval" ||
    method === "item/tool/requestUserInput" ||
    method === "mcpServer/elicitation/request" ||
    method === "execCommandApproval" ||
    method === "applyPatchApproval"
  );
}

export const AppServerThreadGoalPayloadSchema = z.object({
  threadId: z.string().min(1),
  objective: z.string().trim().min(1),
  status: ThreadGoalStatusSchema,
  tokenBudget: z.number().int().positive().nullable(),
  tokensUsed: z.number().int().nonnegative(),
  timeUsedSeconds: z.number().int().nonnegative(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export function promptWithAppServerImageReferences(prompt: string, inputs: AppServerUserInput[]) {
  let imageIndex = 0;
  const labels = inputs.flatMap((input) => {
    switch (input.type) {
      case "image":
      case "localImage":
        imageIndex += 1;
        return [attachmentReferenceLabel(imageIndex - 1)];
      default:
        return [];
    }
  });
  return labels.length > 0 ? `${prompt}\n\n${labels.join("\n")}` : prompt;
}

export function kindFromProtocolType(type: string | undefined) {
  switch (type) {
    case "plan":
    case "turn_plan_updated":
    case "turn/plan/updated":
      return "plan";
    case "request_user_input":
    case "structured_user_input":
    case "structuredUserInput":
      return "structuredUserInput";
    case "approval_request":
    case "approvalRequest":
      return "approvalRequest";
    case "subagent_action":
    case "subagentAction":
    case "collab_agent_tool_call":
    case "collabAgentToolCall":
    case "sub_agent_activity":
    case "subAgentActivity":
      return "subagentAction";
    default:
      return undefined;
  }
}

export function eventItem(event: unknown) {
  if (!event || typeof event !== "object") {
    return undefined;
  }

  const record = event as Record<string, unknown>;
  return record.item && typeof record.item === "object"
    ? (record.item as Record<string, unknown>)
    : record;
}

export function proposedPlanContent(value: string) {
  const match = value.match(/<proposed_plan>\s*([\s\S]*?)\s*<\/proposed_plan>/i);
  return match?.[1]?.trim() || undefined;
}

export function planContentFromRecord(record: Record<string, unknown> | undefined) {
  if (!record) {
    return undefined;
  }

  const explanation = planString(record, ["explanation"]);
  const direct = planString(record, ["markdown", "content", "text", "message"]);
  const nestedPlan =
    planTextFromValue(record.plan) ??
    planTextFromValue(record.steps) ??
    planTextFromValue(record.items) ??
    planTextFromValue(record.body);
  return [explanation, nestedPlan ?? direct].filter(Boolean).join("\n").trim() || undefined;
}

export function planDetailsFromRecord(record: Record<string, unknown> | undefined) {
  return {
    type: firstString(record, ["type"]),
    explanation: planString(record, ["explanation"]),
    plan: record?.plan,
    steps: record?.steps,
    raw: record,
  };
}

export function meaningfulPlanText(value: string) {
  const text = (proposedPlanContent(value) ?? value).trim();
  return text && text.toLowerCase() !== "plan" ? text : undefined;
}

export function attachmentReferenceLabel(index: number, name?: string) {
  const suffix = name ? ` (${name})` : "";
  return `Attached image ${index + 1}${suffix}`;
}

export function planTextFromValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    return meaningfulPlanText(value);
  }
  if (Array.isArray(value)) {
    return (
      value
        .map((step) => planStepText(step))
        .filter(Boolean)
        .join("\n") || undefined
    );
  }
  const record = objectRecord(value);
  return record ? planContentFromRecord(record) : undefined;
}

export function planString(record: Record<string, unknown> | undefined, keys: string[]) {
  for (const key of keys) {
    const value = record?.[key];
    if (typeof value === "string") {
      const text = meaningfulPlanText(value);
      if (text) {
        return text;
      }
    }
  }
  return undefined;
}

export function planStepText(step: unknown) {
  if (typeof step === "string") {
    return meaningfulPlanText(step);
  }
  if (!step || typeof step !== "object") {
    return undefined;
  }
  const record = step as Record<string, unknown>;
  const text =
    planString(record, ["markdown", "content", "text", "title", "description", "summary"]) ??
    planTextFromValue(record.step) ??
    planTextFromValue(record.plan) ??
    planTextFromValue(record.steps) ??
    planTextFromValue(record.items);
  const status = firstString(record, ["status"]);
  return text ? `${status ? `${status}: ` : ""}${text}` : undefined;
}
