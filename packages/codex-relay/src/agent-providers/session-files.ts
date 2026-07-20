import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { ChatMessageKind, ChatMessageRole, ChatMessageState } from "../api-schema.js";

/**
 * Shared helpers for scanning provider-local jsonl session stores
 * (~/.claude/projects, ~/.cursor/projects). Ported from the proven
 * AgentOS bridge sessionsource implementation.
 */

export type NormalizedHistoryEntry = {
  role: ChatMessageRole;
  content: string;
  createdAt?: string;
  details?: Record<string, unknown>;
  kind?: ChatMessageKind;
  state?: ChatMessageState;
};

export type JsonlLineNormalizer = (
  line: string,
) => NormalizedHistoryEntry | NormalizedHistoryEntry[] | undefined;

const TITLE_SCAN_MAX_LINES = 40;

export function textFromContentBlocks(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const record = block as Record<string, unknown>;
    if (
      (record.type === "text" || record.type === "input_text" || record.type === "output_text") &&
      typeof record.text === "string"
    ) {
      parts.push(record.text);
    }
  }
  return parts.join("");
}

export function parseJsonLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export async function readNormalizedHistory(
  path: string,
  normalize: JsonlLineNormalizer,
): Promise<NormalizedHistoryEntry[]> {
  const entries: NormalizedHistoryEntry[] = [];
  const stream = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
  try {
    for await (const line of lines) {
      entries.push(...normalizedEntries(normalize(line)));
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return entries;
}

export type NormalizedHistoryWatcher = {
  dispose: () => void;
  /** Trigger an immediate poll (e.g. when an editor hook reports fresh output). */
  poke: () => void;
};

export async function watchNormalizedHistory(input: {
  path: string;
  normalize: JsonlLineNormalizer;
  emit: (entry: NormalizedHistoryEntry) => void;
  onError?: (error: unknown) => void;
  pollMs?: number;
}): Promise<NormalizedHistoryWatcher> {
  let fileInfo = await stat(input.path);
  let offset = fileInfo.size;
  let inode = fileInfo.ino;
  let pending = "";
  let polling = false;
  let stopped = false;
  const history = dedupeConsecutiveHistory(
    await readNormalizedHistory(input.path, input.normalize),
  );
  let previous = history.at(-1);

  const poll = async () => {
    if (polling || stopped) {
      return;
    }
    polling = true;
    try {
      fileInfo = await stat(input.path);
      if (fileInfo.ino !== inode || fileInfo.size < offset) {
        inode = fileInfo.ino;
        offset = 0;
        pending = "";
        previous = undefined;
      }
      if (fileInfo.size === offset) {
        return;
      }

      const appended = await readUtf8Range(input.path, offset, fileInfo.size - 1);
      offset = fileInfo.size;
      const lines = `${pending}${appended}`.split("\n");
      pending = lines.pop() ?? "";
      if (pending && parseJsonLine(pending)) {
        lines.push(pending);
        pending = "";
      }

      for (const line of lines) {
        for (const message of normalizedEntries(input.normalize(line))) {
          if (
            message.role === "user" &&
            previous?.role === message.role &&
            previous.content === message.content
          ) {
            continue;
          }
          previous = message;
          input.emit(message);
        }
      }
    } catch (error) {
      input.onError?.(error);
    } finally {
      polling = false;
    }
  };

  const timer = setInterval(() => {
    void poll();
  }, input.pollMs ?? 250);
  const dispose = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    clearInterval(timer);
  };
  void poll();
  return {
    dispose,
    poke: () => {
      void poll();
    },
  };
}

/**
 * Cursor's exported transcript fuses thought summaries into the same text
 * block as the visible reply (no structural marker survives the export).
 * Given the exact thought texts reported by the editor's afterAgentThought
 * hook, split those segments back out as collapsed thinking entries instead
 * of leaking them into the chat body.
 */
export function splitFusedThinkingEntries(
  entry: NormalizedHistoryEntry,
  thoughts: readonly string[],
): NormalizedHistoryEntry[] {
  if (entry.role !== "assistant" || (entry.kind && entry.kind !== "chat") || !entry.content) {
    return [entry];
  }
  const candidates = [...new Set(thoughts.map((thought) => thought.trim()).filter(Boolean))]
    .filter((thought) => thought.length >= 24)
    .sort((a, b) => b.length - a.length);
  let remaining = entry.content.trimEnd();
  const trailingThoughts: string[] = [];
  const used = new Set<string>();
  while (remaining) {
    const thought = candidates.find(
      (candidate) => !used.has(candidate) && remaining.endsWith(candidate),
    );
    if (!thought) {
      break;
    }
    used.add(thought);
    trailingThoughts.unshift(thought);
    remaining = remaining.slice(0, -thought.length).trimEnd();
  }
  if (trailingThoughts.length === 0) {
    return [entry];
  }
  return [
    ...(remaining ? [{ ...entry, content: remaining }] : []),
    ...trailingThoughts.map((content) => ({
      role: "reasoning" as const,
      kind: "thinking" as const,
      content,
      state: "completed" as const,
    })),
  ];
}

/**
 * Strips system-injected wrappers (Cursor's <user_query>/<timestamp>/... tags,
 * [Image] placeholders) while preserving the user's message formatting.
 */
export function cleanUserMessageText(raw: string): string {
  const query = /<user_query>\s*([\s\S]*?)<\/user_query>/.exec(raw);
  const text = query?.[1]?.trim()
    ? query[1]
    : raw
        .replace(
          /<(timestamp|image_files|attached_files|system_reminder|system_notification|additional_data|current_file|open_and_recently_viewed_files)>[\s\S]*?<\/\1>/g,
          " ",
        )
        .replace(/\[Image\]/g, " ");
  return text
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function cleanUserTitleText(raw: string): string {
  return cleanUserMessageText(raw).replace(/\s+/g, " ").trim();
}

/** Cursor can persist the same retried user turn several times without an
 * assistant message in between. Keep the transcript equivalent to the IDE UI.
 */
export function dedupeConsecutiveHistory(
  entries: NormalizedHistoryEntry[],
): NormalizedHistoryEntry[] {
  const deduped: NormalizedHistoryEntry[] = [];
  for (const entry of entries) {
    const previous = deduped.at(-1);
    if (
      previous &&
      previous.role === entry.role &&
      previous.content === entry.content &&
      entry.role === "user"
    ) {
      continue;
    }
    deduped.push(entry);
  }
  return deduped;
}

export async function firstUserTitle(
  path: string,
  normalize: JsonlLineNormalizer,
): Promise<string | undefined> {
  const stream = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
  let scanned = 0;
  try {
    for await (const line of lines) {
      scanned += 1;
      for (const entry of normalizedEntries(normalize(line))) {
        if (entry.role === "user") {
          const cleaned = cleanUserTitleText(entry.content);
          if (cleaned) {
            return cleaned.slice(0, 80);
          }
        }
      }
      if (scanned >= TITLE_SCAN_MAX_LINES) {
        return undefined;
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return undefined;
}

export function normalizedEntries(
  result: ReturnType<JsonlLineNormalizer>,
): NormalizedHistoryEntry[] {
  if (!result) {
    return [];
  }
  return Array.isArray(result) ? result : [result];
}

async function readUtf8Range(path: string, start: number, end: number): Promise<string> {
  let result = "";
  const stream = createReadStream(path, { encoding: "utf8", start, end });
  for await (const chunk of stream) {
    result += chunk;
  }
  return result;
}

export type SessionFileEntry = {
  path: string;
  /** File stem (uuid) used as the native thread id. */
  nativeId: string;
  mtimeMs: number;
  sizeBytes: number;
};

export async function listJsonlFiles(directory: string): Promise<SessionFileEntry[]> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return [];
  }
  const entries: SessionFileEntry[] = [];
  for (const name of names) {
    if (!name.endsWith(".jsonl")) {
      continue;
    }
    const path = join(directory, name);
    try {
      const info = await stat(path);
      if (!info.isFile()) {
        continue;
      }
      entries.push({
        path,
        nativeId: name.slice(0, -".jsonl".length),
        mtimeMs: info.mtimeMs,
        sizeBytes: info.size,
      });
    } catch {
      // File disappeared mid-scan; skip it.
    }
  }
  return entries;
}

export async function listSubdirectories(directory: string): Promise<string[]> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}
