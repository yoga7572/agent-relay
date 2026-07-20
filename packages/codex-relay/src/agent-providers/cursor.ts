import { spawn, type ChildProcess } from "node:child_process";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { ThreadSummarySchema, type ThreadSummary } from "../api-schema.js";
import { relayDebugLog } from "../debug-log.js";
import {
  cleanUserMessageText,
  dedupeConsecutiveHistory,
  firstUserTitle,
  listJsonlFiles,
  listSubdirectories,
  normalizedEntries,
  parseJsonLine,
  readNormalizedHistory,
  textFromContentBlocks,
  type NormalizedHistoryEntry,
} from "./session-files.js";
import {
  prefixedThreadId,
  type AgentProvider,
  type ProviderRunInput,
  type ProviderThreadHistory,
  type ProviderTurnEmit,
  type ProviderWatchInput,
} from "./types.js";

const LIST_DEFAULT_LIMIT = 30;
const WATCH_POLL_MS = 250;

function normalizeCursorHistoryLine(line: string): NormalizedHistoryEntry[] {
  const record = parseJsonLine(line);
  if (!record) {
    return [];
  }
  const role = record.role;
  if (role !== "user" && role !== "assistant") {
    return [];
  }
  const message = record.message;
  if (!message || typeof message !== "object") {
    return [];
  }
  const rawContent = (message as Record<string, unknown>).content;
  if (role === "user") {
    const text = textFromContentBlocks(rawContent);
    const content = cleanUserMessageText(text);
    return content
      ? [{ role, kind: "chat", content, createdAt: cursorMessageTimestamp(text) }]
      : [];
  }

  if (typeof rawContent === "string") {
    return rawContent.trim()
      ? [{ role: "assistant", kind: "chat", content: rawContent.trim() }]
      : [];
  }
  if (!Array.isArray(rawContent)) {
    return [];
  }

  const entries: NormalizedHistoryEntry[] = [];
  for (const block of rawContent) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const blockRecord = block as Record<string, unknown>;
    if (
      (blockRecord.type === "text" ||
        blockRecord.type === "input_text" ||
        blockRecord.type === "output_text") &&
      typeof blockRecord.text === "string" &&
      blockRecord.text.trim()
    ) {
      const content = blockRecord.text.trim();
      entries.push({
        role: looksLikeCursorThinking(content) ? "reasoning" : "assistant",
        kind: looksLikeCursorThinking(content) ? "thinking" : "chat",
        content,
        state: "completed",
      });
      continue;
    }
    if (blockRecord.type === "tool_use") {
      const toolEntry = normalizeCursorToolUse(blockRecord);
      if (toolEntry) {
        entries.push(toolEntry);
      }
    }
  }
  return entries;
}

export type CursorProviderOptions = {
  binary?: string;
  projectsDir?: string;
  env?: NodeJS.ProcessEnv;
  watchPollMs?: number;
};

/**
 * Cursor provider backed by the `cursor-agent` CLI.
 *
 * History listing/reading scans ~/.cursor/projects/<project>/agent-transcripts
 * (each thread is a <uuid>/<uuid>.jsonl transcript). Turns run one-shot
 * `cursor-agent -p --output-format stream-json [--resume <id>]` processes,
 * which is the CLI's supported headless resume path.
 */
export class CursorProvider implements AgentProvider {
  readonly name = "cursor" as const;
  private readonly binary: string;
  private readonly projectsDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly watchPollMs: number;
  private readonly running = new Map<string, ChildProcess>();
  private readonly watchDisposers = new Set<() => void>();
  private nextEphemeralKey = 0;

  constructor(options: CursorProviderOptions = {}) {
    this.binary = options.binary ?? process.env.CURSOR_AGENT_BIN?.trim() ?? "cursor-agent";
    this.projectsDir = options.projectsDir ?? join(homedir(), ".cursor", "projects");
    this.env = options.env ?? process.env;
    this.watchPollMs = options.watchPollMs ?? WATCH_POLL_MS;
  }

  async listThreads(limit = LIST_DEFAULT_LIMIT): Promise<ThreadSummary[]> {
    const projectDirs = await listSubdirectories(this.projectsDir);
    const files = (
      await Promise.all(
        projectDirs.map(async (projectName) => {
          const transcriptsDir = join(this.projectsDir, projectName, "agent-transcripts");
          const threadDirs = await listSubdirectories(transcriptsDir);
          const perThread = await Promise.all(
            threadDirs.map((threadDir) => listJsonlFiles(join(transcriptsDir, threadDir))),
          );
          return perThread.flat().map((file) => ({ ...file, projectName }));
        }),
      )
    ).flat();
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const threads: ThreadSummary[] = [];
    const seen = new Set<string>();
    for (const file of files) {
      if (threads.length >= limit) {
        break;
      }
      // Cursor duplicates the same transcript uuid under several project dirs
      // (e.g. real project + empty window); keep the newest copy only.
      if (seen.has(file.nativeId)) {
        continue;
      }
      seen.add(file.nativeId);
      const title = await firstUserTitle(file.path, normalizeCursorHistoryLine);
      if (!title) {
        continue;
      }
      const timestamp = new Date(file.mtimeMs).toISOString();
      threads.push(
        ThreadSummarySchema.parse({
          id: prefixedThreadId(this.name, file.nativeId),
          provider: this.name,
          title,
          createdAt: timestamp,
          updatedAt: timestamp,
          state: "idle",
          source: file.projectName,
          messageCount: 0,
        }),
      );
    }
    return threads;
  }

  async readThreadHistory(nativeThreadId: string): Promise<ProviderThreadHistory | undefined> {
    const path = await this.findTranscript(nativeThreadId);
    if (!path) {
      return undefined;
    }
    const messages = dedupeConsecutiveHistory(
      await readNormalizedHistory(path, normalizeCursorHistoryLine),
    );
    return { messages };
  }

  private async findTranscript(nativeThreadId: string): Promise<string | undefined> {
    if (!/^[A-Za-z0-9._-]+$/.test(nativeThreadId)) {
      return undefined;
    }
    const projectDirs = await listSubdirectories(this.projectsDir);
    let newest: { path: string; mtimeMs: number } | undefined;
    for (const projectName of projectDirs) {
      const files = await listJsonlFiles(
        join(this.projectsDir, projectName, "agent-transcripts", nativeThreadId),
      );
      for (const file of files) {
        if (file.nativeId !== nativeThreadId) {
          continue;
        }
        if (!newest || file.mtimeMs > newest.mtimeMs) {
          newest = { path: file.path, mtimeMs: file.mtimeMs };
        }
      }
    }
    return newest?.path;
  }

  async watchThread(input: ProviderWatchInput): Promise<(() => void) | undefined> {
    const path = await this.findTranscript(input.nativeThreadId);
    if (!path) {
      return undefined;
    }

    // Snapshot the byte boundary before reading history. If Cursor appends in
    // between, the first poll may replay that final line; the duplicate guard
    // below (and the server guard) makes this race lossless.
    let fileInfo = await stat(path);
    let offset = fileInfo.size;
    let inode = fileInfo.ino;
    let pending = "";
    let polling = false;
    let stopped = false;
    const history = dedupeConsecutiveHistory(
      await readNormalizedHistory(path, normalizeCursorHistoryLine),
    );
    let previous = history.at(-1);

    const poll = async () => {
      if (polling || stopped) {
        return;
      }
      polling = true;
      try {
        fileInfo = await stat(path);
        if (fileInfo.ino !== inode || fileInfo.size < offset) {
          inode = fileInfo.ino;
          offset = 0;
          pending = "";
          previous = undefined;
        }
        if (fileInfo.size === offset) {
          return;
        }

        const appended = await readUtf8Range(path, offset, fileInfo.size - 1);
        offset = fileInfo.size;
        const complete = `${pending}${appended}`;
        const lines = complete.split("\n");
        pending = lines.pop() ?? "";
        if (pending && parseJsonLine(pending)) {
          lines.push(pending);
          pending = "";
        }

        for (const line of lines) {
          for (const message of normalizedEntries(normalizeCursorHistoryLine(line))) {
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
        relayDebugLog("agent_provider.cursor.watch_failed", {
          error: error instanceof Error ? error.message : String(error),
          nativeThreadId: input.nativeThreadId,
        });
      } finally {
        polling = false;
      }
    };

    const timer = setInterval(() => {
      void poll();
    }, this.watchPollMs);
    const dispose = () => {
      if (stopped) {
        return;
      }
      stopped = true;
      clearInterval(timer);
      this.watchDisposers.delete(dispose);
    };
    this.watchDisposers.add(dispose);
    void poll();
    return dispose;
  }

  async runTurn(input: ProviderRunInput): Promise<void> {
    const argv = ["-p", "--output-format", "stream-json", "--stream-partial-output"];
    if (input.model) {
      argv.push("--model", input.model);
    }
    if (input.nativeThreadId) {
      argv.push(`--resume=${input.nativeThreadId}`);
    }
    argv.push(input.prompt);

    const child = spawn(this.binary, argv, {
      cwd: input.workspacePath,
      env: this.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let runKey = input.nativeThreadId || `pending-${(this.nextEphemeralKey += 1)}`;
    this.running.set(runKey, child);
    const emit: ProviderTurnEmit = (event) => {
      // Rekey the running map once the CLI reveals the real chat id so that
      // interrupt() works for brand-new threads too.
      if (event.type === "native.id" && event.nativeThreadId !== runKey) {
        this.running.delete(runKey);
        runKey = event.nativeThreadId;
        this.running.set(runKey, child);
      }
      input.emit(event);
    };

    let stderrTail = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-800);
      relayDebugLog("agent_provider.cursor.stderr", {
        text: chunk.toString("utf8").slice(0, 400),
      });
    });

    await new Promise<void>((resolvePromise) => {
      let settled = false;
      let sawResult = false;
      const finish = (error?: string) => {
        if (settled) {
          return;
        }
        settled = true;
        this.running.delete(runKey);
        if (error) {
          input.emit({ type: "turn.failed", error });
        }
        resolvePromise();
      };

      const lines = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
      lines.on("line", (line) => {
        const record = parseJsonLine(line);
        if (!record) {
          return;
        }
        if (this.handleRecord(record, emit)) {
          sawResult = true;
        }
      });

      child.once("error", (error) => {
        finish(`cursor-agent failed to start: ${error.message}`);
      });
      child.once("exit", (code) => {
        if (sawResult) {
          finish();
          return;
        }
        const detail = stderrTail.trim();
        finish(
          code === 0
            ? "cursor-agent exited without a result event."
            : `cursor-agent exited with code ${code ?? "unknown"}${detail ? `: ${detail}` : "."}`,
        );
      });
    });
  }

  /** Returns true when the record is a terminal result event. */
  private handleRecord(record: Record<string, unknown>, emit: ProviderTurnEmit): boolean {
    const type = record.type;

    if (type === "system" && record.subtype === "init") {
      const nativeId =
        typeof record.session_id === "string"
          ? record.session_id
          : typeof record.chatId === "string"
            ? record.chatId
            : "";
      if (nativeId) {
        emit({ type: "native.id", nativeThreadId: nativeId });
      }
      return false;
    }

    if (type === "assistant") {
      const message =
        record.message && typeof record.message === "object"
          ? (record.message as Record<string, unknown>)
          : undefined;
      const text = textFromContentBlocks(message?.content);
      if (text) {
        emit({ type: "assistant.delta", text });
      }
      return false;
    }

    if (type === "tool_call") {
      const name = typeof record.name === "string" ? record.name : "tool";
      emit({
        type: "status.message",
        role: "tool",
        kind: "toolActivity",
        content: name,
        details: { input: safeJsonPreview(record.input ?? record.args) },
      });
      return false;
    }

    if (type === "result") {
      const subtype = typeof record.subtype === "string" ? record.subtype : "success";
      if (subtype === "success") {
        emit({
          type: "turn.completed",
          result: typeof record.result === "string" ? record.result : "",
        });
      } else {
        emit({
          type: "turn.failed",
          error: typeof record.error === "string" ? record.error : `Cursor turn ${subtype}.`,
        });
      }
      return true;
    }

    return false;
  }

  async interrupt(nativeThreadId: string): Promise<boolean> {
    const child = this.running.get(nativeThreadId);
    if (!child) {
      return false;
    }
    return child.kill("SIGINT");
  }

  async shutdown(): Promise<void> {
    for (const dispose of this.watchDisposers) {
      dispose();
    }
    for (const child of this.running.values()) {
      child.kill();
    }
    this.running.clear();
  }
}

async function readUtf8Range(path: string, start: number, end: number): Promise<string> {
  let result = "";
  const stream = createReadStream(path, { encoding: "utf8", start, end });
  for await (const chunk of stream) {
    result += chunk;
  }
  return result;
}

function cursorMessageTimestamp(content: string): string | undefined {
  const match = /<timestamp>\s*([\s\S]*?)<\/timestamp>/.exec(content);
  if (!match?.[1]) {
    return undefined;
  }
  const normalized = match[1].replace(
    /\(UTC([+-])(\d{1,2})(?::(\d{2}))?\)/,
    (_whole, sign: string, hours: string, minutes: string | undefined) =>
      `GMT${sign}${hours.padStart(2, "0")}${minutes ?? "00"}`,
  );
  const timestamp = Date.parse(normalized);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : undefined;
}

function normalizeCursorToolUse(
  block: Record<string, unknown>,
): NormalizedHistoryEntry | undefined {
  const name = typeof block.name === "string" ? block.name : "";
  if (!name) {
    return undefined;
  }
  const input =
    block.input && typeof block.input === "object" && !Array.isArray(block.input)
      ? (block.input as Record<string, unknown>)
      : {};
  const description = stringValue(input.description);

  if (name === "Shell") {
    const command = stringValue(input.command) ?? "Command";
    return {
      role: "tool",
      kind: "commandExecution",
      content: description ?? command,
      state: "completed",
      details: {
        command: description ?? command,
        rawCommand: command,
        cwd: stringValue(input.working_directory),
        provider: "cursor",
        tool: name,
      },
    };
  }

  if (name === "SetActiveBranch") {
    const branch = stringValue(input.branchName) ?? "branch";
    return cursorActivity("Checkout", branch, name, input);
  }

  if (name === "Read" || name === "ReadFile") {
    const path = stringValue(input.path);
    return cursorActivity("Explored", path ? basename(path) : "file", name, input);
  }

  if (name === "rg" || name === "Glob") {
    const query =
      stringValue(input.pattern) ?? stringValue(input.glob_pattern) ?? description ?? "search";
    return cursorActivity("Explored", query, name, input);
  }

  if (name === "Subagent" || name === "Task") {
    const summary =
      description ?? stringValue(input.prompt)?.split("\n")[0]?.trim() ?? "Background agent";
    return {
      role: "tool",
      kind: "subagentAction",
      content: summary,
      state: "completed",
      details: { provider: "cursor", tool: name, input },
    };
  }

  if (name === "TodoWrite") {
    const todos = Array.isArray(input.todos) ? input.todos : [];
    const content = todos
      .flatMap((todo) => {
        if (!todo || typeof todo !== "object") {
          return [];
        }
        const record = todo as Record<string, unknown>;
        const text = stringValue(record.content);
        const status = stringValue(record.status);
        return text ? [`${status === "completed" ? "✓" : "•"} ${text}`] : [];
      })
      .join("\n");
    return {
      role: "status",
      kind: "plan",
      content: content || "Updated task plan",
      state: "completed",
      details: { provider: "cursor", tool: name },
    };
  }

  if (
    name === "ApplyPatch" ||
    name === "StrReplace" ||
    name === "Write" ||
    name === "Edit" ||
    name === "Delete" ||
    name === "EditNotebook"
  ) {
    const path =
      stringValue(input.path) ??
      stringValue(input.target_notebook) ??
      pathFromPatchInput(block.input);
    return {
      role: "tool",
      kind: "fileChange",
      content: path ? `Edited ${basename(path)}` : name,
      state: "completed",
      details: {
        changes: path ? [{ kind: name === "Delete" ? "deleted" : "modified", path }] : [],
        provider: "cursor",
        tool: name,
      },
    };
  }

  if (name === "WebSearch" || name === "WebFetch") {
    const query = stringValue(input.search_term) ?? stringValue(input.url) ?? description ?? name;
    return {
      role: "tool",
      kind: "webSearch",
      content: query,
      state: "completed",
      details: { provider: "cursor", query, tool: name },
    };
  }

  return cursorActivity(description ? "Ran" : "Called", description ?? name, name, input);
}

function cursorActivity(
  label: string,
  detail: string,
  tool: string,
  input: Record<string, unknown>,
): NormalizedHistoryEntry {
  return {
    role: "tool",
    kind: "toolActivity",
    content: detail,
    state: "completed",
    details: {
      detail,
      input,
      label,
      provider: "cursor",
      tool,
    },
  };
}

function looksLikeCursorThinking(content: string): boolean {
  const trimmed = content.trim();
  if (
    /^\*\*[^*\n]{2,80}\*\*\s*\n+(?:I(?:'m|’m| need| should| want| can| will)|Let me|We need)\b/.test(
      trimmed,
    )
  ) {
    return true;
  }
  return /^(?:I(?:'m|’m| need| should| want| can| will)|Let me|Now (?:I|let me)|So I(?:'|’| am| have)|We need)\b/i.test(
    trimmed,
  );
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function pathFromPatchInput(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  return /^\*\*\* (?:Add|Update) File: (.+)$/m.exec(value)?.[1]?.trim();
}

function safeJsonPreview(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}).slice(0, 400);
  } catch {
    return "";
  }
}
