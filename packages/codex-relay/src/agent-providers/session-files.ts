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
