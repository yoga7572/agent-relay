import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ChatMessageSchema,
  ThreadSummarySchema,
  type ChatMessage,
  type ThreadSummary,
} from "./api-schema.js";
import {
  agentMessageParts,
  largeTextPreview,
  localImageAttachmentDetails,
  materializeDataUriImage,
  preview,
  summarizeFileChanges,
} from "./message-content.js";
import { defaultWorkspacePath, firstNumber, firstString, stringArray } from "./workspace-ops.js";

type ThreadMetadata = ThreadSummary;

export function rememberRolloutThreadMessages(
  threads: Map<string, ThreadMetadata>,
  thread: ThreadMetadata,
  messages: ChatMessage[],
  messageCountLowerBound = messages.length,
) {
  const messageCount = Math.max(thread.messageCount, messages.length, messageCountLowerBound);
  const lastMessage = messages[messages.length - 1];
  const nextThread = ThreadSummarySchema.parse({
    ...thread,
    messageCount,
    lastMessagePreview: lastMessage?.content
      ? preview(lastMessage.content)
      : thread.lastMessagePreview,
    lastActivityAt: lastMessage?.createdAt ?? thread.lastActivityAt,
  });
  threads.set(thread.id, nextThread);
  return nextThread;
}

export function rolloutThreadMetadata(
  threadId: string,
  workspacePath: string,
  rolloutPath: string,
  messages: ChatMessage[],
) {
  const rolloutStat = statSync(rolloutPath);
  const firstMessage = messages[0];
  const lastMessage = messages[messages.length - 1];
  const createdAt = firstMessage?.createdAt ?? new Date(rolloutStat.birthtimeMs).toISOString();
  const updatedAt = lastMessage?.createdAt ?? new Date(rolloutStat.mtimeMs).toISOString();
  return ThreadSummarySchema.parse({
    id: threadId,
    title:
      readSessionIndexThreadTitle(threadId) ??
      preview(lastMessage?.content || firstMessage?.content || "Codex thread"),
    createdAt,
    updatedAt,
    state: "idle",
    cwd: workspacePath,
    source: "app",
    messageCount: messages.length,
    lastMessagePreview: lastMessage?.content ? preview(lastMessage.content) : undefined,
    lastActivityAt: updatedAt,
  });
}

export function readSessionIndexThreadTitle(threadId: string) {
  const indexPath = join(
    process.env.CODEX_HOME || join(homedir(), ".codex"),
    "session_index.jsonl",
  );
  if (!existsSync(indexPath)) {
    return undefined;
  }
  for (const line of readFileSync(indexPath, "utf8").split("\n")) {
    if (!line.includes(threadId)) {
      continue;
    }
    try {
      const record = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
      if (record.id === threadId && typeof record.thread_name === "string") {
        return record.thread_name;
      }
    } catch {
      // Ignore malformed index entries.
    }
  }
  return undefined;
}

export function readRolloutThreadMessages(threadId: string, workspacePath = defaultWorkspacePath) {
  const rolloutPath = findRolloutFileForThread(threadId);
  if (!rolloutPath) {
    return { messageCountLowerBound: 0, messages: [], rolloutPath };
  }

  const collected: ChatMessage[] = [];
  const applyPatchInputs = new Map<string, string>();
  const handledApplyPatchCallIds = new Set<string>();
  const pendingApplyPatchChanges: RolloutPatchChange[] = [];
  const lines = readFileSync(rolloutPath, "utf8").split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const lineNumber = index + 1;
    if (!line.trim()) {
      continue;
    }
    if (!isRolloutMessageLine(line)) {
      continue;
    }
    try {
      const record = JSON.parse(line) as {
        payload?: Record<string, unknown>;
        timestamp?: unknown;
        type?: unknown;
      };
      rememberRolloutApplyPatchInput(record, applyPatchInputs);
      collectRolloutApplyPatchOutput(
        record,
        workspacePath,
        applyPatchInputs,
        handledApplyPatchCallIds,
        pendingApplyPatchChanges,
      );
      if (isRolloutTaskComplete(record) && pendingApplyPatchChanges.length > 0) {
        collected.push(
          rolloutApplyPatchSummaryMessage(
            threadId,
            record,
            `rollout:${lineNumber}:apply_patch`,
            pendingApplyPatchChanges,
          ),
        );
        pendingApplyPatchChanges.length = 0;
        continue;
      }
      const message = rolloutRecordMessage(
        threadId,
        record,
        `rollout:${lineNumber}`,
        workspacePath,
      );
      if (!message) {
        continue;
      }
      collected.push(message);
      const patchApplyEndCallId = rolloutPatchApplyEndCallId(record);
      if (patchApplyEndCallId) {
        handledApplyPatchCallIds.add(patchApplyEndCallId);
        pendingApplyPatchChanges.splice(
          0,
          pendingApplyPatchChanges.length,
          ...pendingApplyPatchChanges.filter((change) => change.callId !== patchApplyEndCallId),
        );
      }
    } catch {
      // Ignore corrupt/incomplete JSONL lines; the active writer can append while we read.
    }
  }
  return {
    messageCountLowerBound: collected.length,
    messages: collected,
    rolloutPath,
  };
}

export function findRolloutFileForThread(threadId: string) {
  const sessionsRoot = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
  if (!existsSync(sessionsRoot)) {
    return undefined;
  }
  const stack = [sessionsRoot];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const entryPath = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(entryPath);
        continue;
      }
      if (entry.isFile() && entry.name.includes(threadId) && entry.name.endsWith(".jsonl")) {
        return entryPath;
      }
    }
  }
  return undefined;
}

export function isRolloutTaskComplete(record: {
  payload?: Record<string, unknown>;
  type?: unknown;
}) {
  return record.type === "event_msg" && record.payload?.type === "task_complete";
}

export type RolloutPatchChange = {
  callId?: string;
  kind: string;
  patch?: string;
  path: string;
};

export function rolloutRecordMessage(
  threadId: string,
  record: { payload?: Record<string, unknown>; timestamp?: unknown; type?: unknown },
  messageKey: string,
  workspacePath = defaultWorkspacePath,
) {
  const timestamp =
    typeof record.timestamp === "string" ? record.timestamp : new Date().toISOString();
  const payload = record.payload;
  if (!payload) {
    return undefined;
  }

  if (record.type === "event_msg" && payload.type === "user_message") {
    const content = firstString(payload, ["message"]);
    if (!content) {
      return undefined;
    }
    return ChatMessageSchema.parse({
      id: `${messageKey}:user`,
      threadId,
      role: "user",
      content,
      details: rolloutUserMessageDetails(payload),
      createdAt: timestamp,
      state: "completed",
    });
  }

  if (record.type === "event_msg" && payload.type === "agent_message") {
    const content = firstString(payload, ["message"]);
    if (!content) {
      return undefined;
    }
    const messageParts = agentMessageParts(content);
    return ChatMessageSchema.parse({
      id: `${messageKey}:assistant`,
      threadId,
      role: "assistant",
      content: messageParts.content,
      details: messageParts.details,
      createdAt: timestamp,
      state: "completed",
    });
  }

  if (record.type === "event_msg" && payload.type === "patch_apply_end") {
    const changes = rolloutPatchApplyChanges(payload.changes, workspacePath);
    if (changes.length === 0) {
      return undefined;
    }
    const patchPreview = largeTextPreview(rolloutPatchPreview(changes));
    return ChatMessageSchema.parse({
      id: `${messageKey}:patch:${firstString(payload, ["call_id"]) ?? ""}`,
      threadId,
      role: "tool",
      kind: "fileChange",
      content: summarizeFileChanges(changes),
      createdAt: timestamp,
      state: "completed",
      details: {
        changes: changes.map(publicRolloutPatchChange),
        patch: patchPreview?.text,
        patchOriginalLength: patchPreview?.originalLength,
        patchTruncated: patchPreview?.truncated,
      },
    });
  }

  if (record.type === "event_msg" && payload.type === "exec_command_end") {
    const command = Array.isArray(payload.command)
      ? payload.command.map((part) => String(part)).join(" ")
      : firstString(payload, ["command"]) || "Command";
    const outputPreview = largeTextPreview(firstString(payload, ["aggregated_output"]));
    return ChatMessageSchema.parse({
      id: `${messageKey}:command:${firstString(payload, ["call_id"]) ?? ""}`,
      threadId,
      role: "tool",
      kind: "commandExecution",
      content: command,
      createdAt: timestamp,
      state: "completed",
      details: {
        command,
        cwd: firstString(payload, ["cwd"]),
        exitCode: firstNumber(payload, ["exit_code"]),
        output: outputPreview?.text,
        outputOriginalLength: outputPreview?.originalLength,
        outputTruncated: outputPreview?.truncated,
      },
    });
  }

  if (record.type === "event_msg" && payload.type === "mcp_tool_call_end") {
    const invocation =
      payload.invocation && typeof payload.invocation === "object"
        ? (payload.invocation as Record<string, unknown>)
        : undefined;
    const server = invocation ? firstString(invocation, ["server"]) : undefined;
    const tool = invocation ? firstString(invocation, ["tool"]) : undefined;
    return ChatMessageSchema.parse({
      id: `${messageKey}:mcp:${firstString(payload, ["call_id"]) ?? ""}`,
      threadId,
      role: "tool",
      kind: "toolActivity",
      content: [server, tool].filter(Boolean).join(".") || "Tool call",
      createdAt: timestamp,
      state: "completed",
      details: { server, tool },
    });
  }

  return undefined;
}

export function rolloutUserMessageDetails(payload: Record<string, unknown>) {
  const attachments = [
    ...rolloutImageAttachments(payload.images, "dataUri"),
    ...rolloutImageAttachments(payload.local_images, "path"),
  ];
  return attachments.length > 0 ? { attachments } : undefined;
}

export function rolloutImageAttachments(value: unknown, source: "dataUri" | "path") {
  return stringArray(value).flatMap((image, index) => {
    const name = source === "path" ? basename(image) : `image-${index + 1}.png`;
    if (source === "dataUri") {
      const materialized = materializeDataUriImage(image, name);
      return materialized ? [materialized] : [];
    }
    return localImageAttachmentDetails(image, name);
  });
}

export function rememberRolloutApplyPatchInput(
  record: { payload?: Record<string, unknown>; type?: unknown },
  applyPatchInputs: Map<string, string>,
) {
  const payload = record.payload;
  if (
    record.type !== "response_item" ||
    payload?.type !== "custom_tool_call" ||
    firstString(payload, ["name"]) !== "apply_patch"
  ) {
    return;
  }

  const callId = firstString(payload, ["call_id"]);
  const input = firstString(payload, ["input"]);
  if (callId && input) {
    applyPatchInputs.set(callId, input);
  }
}

export function collectRolloutApplyPatchOutput(
  record: { payload?: Record<string, unknown>; timestamp?: unknown; type?: unknown },
  workspacePath: string,
  applyPatchInputs: Map<string, string>,
  handledApplyPatchCallIds: ReadonlySet<string>,
  pendingApplyPatchChanges: RolloutPatchChange[],
) {
  const payload = record.payload;
  const callId = firstString(payload, ["call_id"]);
  if (
    record.type !== "response_item" ||
    payload?.type !== "custom_tool_call_output" ||
    !callId ||
    handledApplyPatchCallIds.has(callId)
  ) {
    return;
  }

  const output = rolloutCustomToolOutputText(payload);
  const changes = rolloutApplyPatchOutputChanges(output, workspacePath);
  if (changes.length === 0) {
    return;
  }

  const patch = callId ? applyPatchInputs.get(callId) : undefined;
  for (const change of changes) {
    pendingApplyPatchChanges.push({
      ...change,
      callId,
      patch,
    });
  }
}

export function rolloutApplyPatchSummaryMessage(
  threadId: string,
  record: { payload?: Record<string, unknown>; timestamp?: unknown },
  messageKey: string,
  pendingApplyPatchChanges: RolloutPatchChange[],
) {
  const timestamp =
    typeof record.timestamp === "string" ? record.timestamp : new Date().toISOString();
  const uniquePatches = [...new Set(pendingApplyPatchChanges.map((change) => change.patch))];
  const patchPreview = largeTextPreview(
    uniquePatches.filter((patch): patch is string => Boolean(patch)).join("\n"),
  );
  return ChatMessageSchema.parse({
    id: `${messageKey}:summary`,
    threadId,
    role: "tool",
    kind: "fileChange",
    content: summarizeFileChanges(pendingApplyPatchChanges),
    createdAt: timestamp,
    state: "completed",
    details: {
      changes: pendingApplyPatchChanges.map(publicRolloutPatchChange),
      patch: patchPreview?.text,
      patchOriginalLength: patchPreview?.originalLength,
      patchTruncated: patchPreview?.truncated,
    },
  });
}

export function rolloutPatchApplyEndCallId(record: {
  payload?: Record<string, unknown>;
  type?: unknown;
}) {
  if (record.type !== "event_msg" || record.payload?.type !== "patch_apply_end") {
    return undefined;
  }
  return firstString(record.payload, ["call_id"]);
}

export function publicRolloutPatchChange(change: RolloutPatchChange) {
  const { callId: _callId, patch: _patch, ...publicChange } = change;
  return publicChange;
}

export function rolloutPatchPreview(changes: RolloutPatchChange[]) {
  return changes
    .flatMap((change) => {
      if (!change.patch) {
        return [];
      }
      if (hasPatchFileHeader(change.patch)) {
        return [change.patch];
      }
      return [`*** ${patchHeaderChangeKind(change.kind)} File: ${change.path}\n${change.patch}`];
    })
    .join("\n");
}

export function hasPatchFileHeader(patch: string) {
  return /^(?:diff --git |\*\*\* (?:Add|Update|Delete) File: )/m.test(patch);
}

export function patchHeaderChangeKind(kind: string) {
  if (kind === "added") {
    return "Add";
  }
  if (kind === "deleted") {
    return "Delete";
  }
  return "Update";
}

export function rolloutCustomToolOutputText(payload: Record<string, unknown>) {
  const rawOutput = firstString(payload, ["output"]);
  if (!rawOutput) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(rawOutput) as { output?: unknown };
    return typeof parsed.output === "string" ? parsed.output : rawOutput;
  } catch {
    return rawOutput;
  }
}

export function rolloutApplyPatchOutputChanges(value: string | undefined, workspacePath: string) {
  if (!value || !value.includes("Updated the following files")) {
    return [];
  }

  return value.split("\n").flatMap((line): RolloutPatchChange[] => {
    const match = line.match(/^\s*([ADM])\s+(.+?)\s*$/);
    if (!match) {
      return [];
    }

    return [
      {
        kind: rolloutPatchChangeKind(
          match[1] === "A" ? "added" : match[1] === "D" ? "deleted" : "modified",
        ),
        path: rolloutPatchDisplayPath(match[2] ?? "", workspacePath),
      },
    ];
  });
}

export function rolloutPatchApplyChanges(
  value: unknown,
  workspacePath = defaultWorkspacePath,
): RolloutPatchChange[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return [];
  }

  return Object.entries(value as Record<string, unknown>).flatMap(([rawPath, rawChange]) => {
    if (!rawChange || typeof rawChange !== "object") {
      return [];
    }

    const record = rawChange as Record<string, unknown>;
    const type = firstString(record, ["type"]) ?? "modified";
    return [
      {
        kind: rolloutPatchChangeKind(type),
        patch: firstString(record, ["unified_diff", "patch"]),
        path: rolloutPatchDisplayPath(rawPath, workspacePath),
      },
    ];
  });
}

export function rolloutPatchChangeKind(type: string) {
  const normalized = type.toLowerCase();
  if (["add", "added", "create", "created"].includes(normalized)) {
    return "added";
  }
  if (["delete", "deleted", "remove", "removed"].includes(normalized)) {
    return "deleted";
  }
  if (["move", "moved", "rename", "renamed"].includes(normalized)) {
    return "renamed";
  }
  return "modified";
}

export function rolloutPatchDisplayPath(value: string, workspacePath = defaultWorkspacePath) {
  const filePath = value.startsWith("file://") ? fileUrlPath(value) : value;
  if (!isAbsolute(filePath)) {
    return filePath;
  }

  const rootPath = resolve(workspacePath);
  const relativePath = relative(rootPath, filePath);
  return relativePath && !relativePath.startsWith("..") && !isAbsolute(relativePath)
    ? relativePath.split("\\").join("/")
    : filePath;
}

export function fileUrlPath(value: string) {
  try {
    return fileURLToPath(value);
  } catch {
    return value;
  }
}

export function isRolloutMessageLine(line: string) {
  return (
    (line.includes('"type":"event_msg"') &&
      (line.includes('"type":"user_message"') ||
        line.includes('"type":"agent_message"') ||
        line.includes('"type":"patch_apply_end"') ||
        line.includes('"type":"task_complete"') ||
        line.includes('"type":"exec_command_end"') ||
        line.includes('"type":"mcp_tool_call_end"'))) ||
    (line.includes('"type":"response_item"') &&
      (line.includes('"type":"custom_tool_call"') ||
        line.includes('"type":"custom_tool_call_output"')))
  );
}
