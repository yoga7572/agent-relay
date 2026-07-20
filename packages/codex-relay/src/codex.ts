import { accessSync, constants } from "node:fs";
import { Codex } from "@openai/codex-sdk";
import type { KnownReasoningEffort } from "./api-schema.js";

export type CodexRunResult = unknown;

export type CodexStreamedResult = {
  events: AsyncIterable<unknown>;
};

export type CodexThread = {
  id?: string | null;
  threadId?: string;
  run(prompt: string, options?: unknown): Promise<CodexRunResult>;
  runStreamed?(prompt: string, options?: unknown): Promise<CodexStreamedResult>;
};

export type CodexThreadOptions = {
  approvalPolicy?: "never" | "on-request" | "on-failure" | "untrusted";
  model?: string;
  modelReasoningEffort?: KnownReasoningEffort;
  sandboxMode?: "read-only" | "workspace-write" | "danger-full-access";
  workingDirectory?: string;
  skipGitRepoCheck?: boolean;
};

export type CodexClient = {
  startThread(options?: CodexThreadOptions): CodexThread;
  resumeThread(threadId: string, options?: CodexThreadOptions): CodexThread;
};

// Fallback for machines where the npm-vendored codex binary is unavailable
// (e.g. optional platform deps were skipped): reuse CODEX_BIN or the codex
// bundled inside the ChatGPT desktop app instead of failing at startup.
const MACOS_BUNDLED_CODEX = "/Applications/ChatGPT.app/Contents/Resources/codex";

export function resolveCodexPathOverride(env: NodeJS.ProcessEnv = process.env) {
  const candidates = [env.CODEX_BIN?.trim(), MACOS_BUNDLED_CODEX];
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return undefined;
}

export function createCodexClient(): CodexClient {
  const codexPathOverride = resolveCodexPathOverride();
  if (codexPathOverride) {
    return new Codex({ codexPathOverride }) as CodexClient;
  }
  return new Codex() as CodexClient;
}

export function getThreadId(thread: CodexThread) {
  return thread.id ?? thread.threadId ?? undefined;
}

export function stringifyRunResult(result: CodexRunResult) {
  if (typeof result === "string") {
    return result;
  }

  if (result && typeof result === "object") {
    const record = result as Record<string, unknown>;
    const knownText =
      record.finalResponse ??
      record.final_response ??
      record.outputText ??
      record.output_text ??
      record.text;

    if (typeof knownText === "string") {
      return knownText;
    }
  }

  return JSON.stringify(result, null, 2);
}

export function extractStreamText(event: unknown) {
  if (!event || typeof event !== "object") {
    return undefined;
  }

  const record = event as Record<string, unknown>;
  const item =
    record.item && typeof record.item === "object"
      ? (record.item as Record<string, unknown>)
      : undefined;
  const candidate =
    record.delta ??
    record.text ??
    record.message ??
    item?.text ??
    item?.aggregated_output ??
    item?.command;

  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

export function classifyStreamEvent(
  event: unknown,
): "assistant" | "reasoning" | "tool" | "status" | "error" {
  if (!event || typeof event !== "object") {
    return "status";
  }

  const record = event as Record<string, unknown>;
  if (record.type === "error" || record.type === "turn.failed") {
    return "error";
  }

  const item =
    record.item && typeof record.item === "object"
      ? (record.item as Record<string, unknown>)
      : undefined;
  switch (item?.type) {
    case "agent_message":
      return "assistant";
    case "reasoning":
      return "reasoning";
    case "command_execution":
    case "file_change":
    case "mcp_tool_call":
    case "web_search":
      return "tool";
    default:
      return "status";
  }
}
