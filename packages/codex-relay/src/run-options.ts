/**
 * Prompt assembly and run configuration: attachment references, collaboration
 * mode templates, thread/turn option building, and runtime mode resolution.
 */
import { readFileSync } from "node:fs";

import {
  KnownReasoningEffortSchema,
  normalizePromptContext,
  type PromptAttachment,
  type PromptSkill,
  type RuntimeMode,
  type RuntimePreferences,
  type ThreadCollaborationMode,
  type ThreadSummary,
} from "./api-schema.js";
import type { AppServerTurnStartParams, AppServerUserInput } from "./app-server.js";
import { attachmentReferenceLabel, defaultCodexModel } from "./app-server-mapping.js";
import type { CodexClient } from "./codex.js";
import { resolveRuntimeOptions, type RuntimeOptionSubset } from "./thread-store.js";
const collaborationModeTemplateNames = ["default", "execute", "pair_programming", "plan"] as const;

const knownCollaborationModeNames = "Default and Plan";

export function readCollaborationModeTemplate(
  name: (typeof collaborationModeTemplateNames)[number],
) {
  return readFileSync(new URL(`./collaboration-mode-templates/${name}.md`, import.meta.url), "utf8")
    .replaceAll("{{KNOWN_MODE_NAMES}}", knownCollaborationModeNames)
    .trim();
}

export const collaborationModeTemplates = Object.fromEntries(
  collaborationModeTemplateNames.map((name) => [name, readCollaborationModeTemplate(name)]),
) as Record<(typeof collaborationModeTemplateNames)[number], string>;

export function promptWithAttachments(prompt: string, attachments: PromptAttachment[]) {
  if (attachments.length === 0) {
    return prompt;
  }

  const attachmentPayload = attachments
    .map((attachment, index) => {
      const name = attachment.name ? ` (${attachment.name})` : "";
      const reference = attachment.path ?? attachment.url ?? "";
      const kind = attachment.type === "image" ? "image" : "document";
      return `Attached ${kind} ${index + 1}${name}${reference ? `:\n${reference}` : ""}`;
    })
    .join("\n\n");

  return `${prompt}\n\n${attachmentPayload}`;
}

export function promptWithAttachmentReferences(prompt: string, attachments: PromptAttachment[]) {
  if (attachments.length === 0) {
    return prompt;
  }

  const attachmentPayload = attachments
    .map((attachment, index) =>
      attachment.type === "image"
        ? attachmentReferenceLabel(index, attachment.name)
        : `Attached document ${index + 1}${attachment.name ? ` (${attachment.name})` : ""}`,
    )
    .join("\n");

  return `${prompt}\n\n${attachmentPayload}`;
}

export function appServerTurnInput(
  prompt: string,
  attachments: PromptAttachment[],
  skills: PromptSkill[],
): AppServerTurnStartParams["input"] {
  const context = normalizePromptContext({ attachments, skills });
  const attachmentInputs: AppServerUserInput[] = [];
  for (const attachment of context.attachments) {
    if (attachment.type === "document" && attachment.path) {
      attachmentInputs.push({
        type: "mention",
        name: attachment.name ?? attachment.path.split(/[\\/]/).pop() ?? attachment.path,
        path: attachment.path,
      });
    } else if (attachment.path) {
      attachmentInputs.push({ type: "localImage", path: attachment.path });
    } else if (attachment.url) {
      attachmentInputs.push({ type: "image", url: attachment.url });
    }
  }
  const mentionInputs = appServerFileMentionsFromPrompt(prompt);
  return [
    { type: "text", text: prompt, text_elements: [] },
    ...attachmentInputs,
    ...mentionInputs,
    ...context.skills.map((skill) => ({
      type: "skill" as const,
      name: skill.name,
      path: skill.path,
    })),
  ];
}

export function appServerFileMentionsFromPrompt(prompt: string): AppServerUserInput[] {
  const mentions: AppServerUserInput[] = [];
  const seenPaths = new Set<string>();
  const linkPattern = /\[((?:\\.|[^\]\\])*)\]\(file:\/\/([^?)]*)(?:\?[^)]*)?\)/g;
  let match: RegExpExecArray | null;
  while ((match = linkPattern.exec(prompt))) {
    const path = decodePromptLinkValue(match[2] ?? "").trim();
    if (!path || seenPaths.has(path)) {
      continue;
    }
    seenPaths.add(path);
    const label = (match[1] ?? "").replace(/\\(.)/g, "$1").trim();
    mentions.push({
      type: "mention",
      name: label || path.split("/").pop() || path,
      path,
    });
  }
  return mentions;
}

function decodePromptLinkValue(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function promptForCollaborationMode(
  prompt: string,
  collaborationMode?: ThreadCollaborationMode,
) {
  if (collaborationMode !== "plan") {
    return prompt;
  }
  return `${collaborationModeTemplates.plan}\n\nUser request:\n${prompt}`;
}

export function appServerCollaborationMode(options: {
  collaborationMode?: ThreadCollaborationMode;
  model?: string;
  reasoningEffort?: string;
}): AppServerTurnStartParams["collaborationMode"] {
  if (!options.collaborationMode) {
    return null;
  }

  return {
    mode: options.collaborationMode,
    settings: {
      developer_instructions: null,
      model: options.model ?? defaultCodexModel,
      reasoning_effort: options.reasoningEffort ?? null,
    },
  };
}

export function buildThreadOptions(
  base: Parameters<CodexClient["startThread"]>[0],
  options: {
    approvalPolicy?: string;
    model?: string;
    serviceTier?: string;
    reasoningEffort?: string;
    runtimeMode?: RuntimeMode;
    sandboxMode?: string;
  },
): Parameters<CodexClient["startThread"]>[0] {
  const runtime = resolveRuntimeOptions(options.runtimeMode);
  const reasoningEffort = KnownReasoningEffortSchema.safeParse(options.reasoningEffort);
  return {
    ...base,
    ...runtime,
    ...(options.model ? { model: options.model } : {}),
    ...(reasoningEffort.success ? { modelReasoningEffort: reasoningEffort.data } : {}),
    ...(options.approvalPolicy ? { approvalPolicy: options.approvalPolicy as never } : {}),
    ...(options.sandboxMode ? { sandboxMode: options.sandboxMode as never } : {}),
  };
}

export function withRuntimePreferences<T extends RuntimeOptionSubset>(
  preferences: RuntimePreferences,
  options: T,
): T {
  return {
    ...options,
    approvalPolicy: options.approvalPolicy,
    model: options.model ?? preferences.model,
    serviceTier: options.serviceTier ?? preferences.serviceTier,
    reasoningEffort: options.reasoningEffort ?? preferences.reasoningEffort,
    runtimeMode: options.runtimeMode ?? preferences.runtimeMode,
    sandboxMode: options.sandboxMode,
  };
}

export function inheritSharedThreadSettings<T extends RuntimeOptionSubset>(
  options: T,
  thread: Pick<ThreadSummary, "runtimeOwner"> | undefined,
): T {
  if (thread?.runtimeOwner !== "desktop" && thread?.runtimeOwner !== "shared") {
    return options;
  }
  return {
    ...options,
    approvalPolicy: undefined,
    collaborationMode: undefined,
    inheritThreadSettings: true,
    model: undefined,
    reasoningEffort: undefined,
    runtimeMode: undefined,
    sandboxMode: undefined,
    serviceTier: undefined,
  };
}

export function resolveAppServerRuntime(
  options: RuntimeOptionSubset | undefined,
  workspacePath: string,
) {
  if (options?.inheritThreadSettings) {
    return {
      approvalPolicy: undefined,
      sandbox: undefined,
      sandboxPolicy: undefined,
    };
  }
  const runtime = resolveRuntimeOptions(options?.runtimeMode) ?? {};
  const sandbox = options?.sandboxMode ?? runtime.sandboxMode ?? "workspace-write";
  const approvalPolicy = options?.approvalPolicy ?? runtime.approvalPolicy ?? "on-request";
  return {
    // New app-server versions renamed the legacy on-failure policy to untrusted.
    approvalPolicy: approvalPolicy === "on-failure" ? "untrusted" : approvalPolicy,
    sandbox,
    sandboxPolicy: sandboxPolicyForMode(sandbox, workspacePath),
  };
}

export function sandboxPolicyForMode(sandboxMode: string, workspacePath: string) {
  if (sandboxMode === "danger-full-access") {
    return { type: "dangerFullAccess" };
  }
  if (sandboxMode === "read-only") {
    return {
      type: "readOnly",
      access: { type: "fullAccess" },
      networkAccess: false,
    };
  }
  return {
    type: "workspaceWrite",
    writableRoots: [workspacePath],
    readOnlyAccess: { type: "fullAccess" },
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}

export function hasExplicitRunOptions(options: {
  approvalPolicy?: string;
  collaborationMode?: ThreadCollaborationMode;
  model?: string;
  serviceTier?: string;
  reasoningEffort?: string;
  runtimeMode?: RuntimeMode;
  sandboxMode?: string;
}) {
  return Boolean(
    options.model ||
    options.serviceTier ||
    options.reasoningEffort ||
    options.approvalPolicy ||
    options.sandboxMode ||
    options.collaborationMode === "plan" ||
    options.runtimeMode,
  );
}
