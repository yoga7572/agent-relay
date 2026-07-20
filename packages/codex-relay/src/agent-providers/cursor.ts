import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { ThreadSummarySchema, type ThreadSummary } from "../api-schema.js";
import { relayDebugLog } from "../debug-log.js";
import { CursorAcpSession } from "./cursor-acp.js";
import {
  cleanUserMessageText,
  dedupeConsecutiveHistory,
  firstUserTitle,
  listJsonlFiles,
  listSubdirectories,
  parseJsonLine,
  readNormalizedHistory,
  textFromContentBlocks,
  watchNormalizedHistory,
  type NormalizedHistoryEntry,
} from "./session-files.js";
import {
  prefixedThreadId,
  type AgentProvider,
  type ProviderHookEvent,
  type ProviderRunInput,
  type ProviderThreadHistory,
  type ProviderTurnEmit,
  type ProviderWatchInput,
} from "./types.js";

const LIST_DEFAULT_LIMIT = 30;
const WATCH_POLL_MS = 250;
/** Hook-reported "running" decays after this long without a stop event. */
const HOOK_ACTIVITY_TTL_MS = 30 * 60 * 1000;
/** Hook events that mean the IDE agent loop is actively producing output. */
const HOOK_RUNNING_EVENTS = new Set([
  "sessionStart",
  "beforeSubmitPrompt",
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
  "beforeShellExecution",
  "afterShellExecution",
  "beforeMCPExecution",
  "afterMCPExecution",
  "beforeReadFile",
  "afterFileEdit",
  "afterAgentResponse",
  "afterAgentThought",
  "subagentStart",
  "subagentStop",
]);
const HOOK_IDLE_EVENTS = new Set(["stop", "sessionEnd"]);
const SYNTHETIC_QUESTION_SKIP =
  "Questions skipped by the user, continue with the information you already have";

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
  legacyTurns?: boolean;
  watchPollMs?: number;
};

/**
 * Cursor provider backed by the `cursor-agent` CLI.
 *
 * History listing/reading scans ~/.cursor/projects/<project>/agent-transcripts
 * (each thread is a <uuid>/<uuid>.jsonl transcript). Controllable turns use
 * Cursor's bidirectional ACP server. Set CURSOR_AGENT_MODE=legacy only for
 * explicitly retained pre-ACP sessions; the legacy path is fail-closed on the
 * known synthetic AskQuestion response.
 */
export class CursorProvider implements AgentProvider {
  readonly name = "cursor" as const;
  private readonly binary: string;
  private readonly projectsDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly legacyTurns: boolean;
  private readonly watchPollMs: number;
  private readonly acpSessions = new Map<string, CursorAcpSession>();
  private readonly legacyRunning = new Map<string, ChildProcess>();
  private readonly watchDisposers = new Set<() => void>();
  private readonly watchPokes = new Map<string, Set<() => void>>();
  private readonly hookActivity = new Map<
    string,
    { running: boolean; transcriptPath?: string; updatedAt: number }
  >();
  private nextEphemeralKey = 0;

  constructor(options: CursorProviderOptions = {}) {
    this.binary = options.binary ?? process.env.CURSOR_AGENT_BIN?.trim() ?? "cursor-agent";
    this.projectsDir = options.projectsDir ?? join(homedir(), ".cursor", "projects");
    this.env = options.env ?? process.env;
    this.legacyTurns =
      options.legacyTurns ?? this.env.CURSOR_AGENT_MODE?.trim().toLowerCase() === "legacy";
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
          state: this.hookRunning(file.nativeId) ? "running" : "idle",
          source: file.projectName,
          messageCount: 0,
        }),
      );
    }

    // Hook-known conversations whose transcript lives outside projectsDir
    // (or was created after the scan) still deserve a list entry.
    for (const [nativeId, activity] of this.hookActivity) {
      if (threads.length >= limit) {
        break;
      }
      if (seen.has(nativeId) || !activity.transcriptPath) {
        continue;
      }
      const title = await firstUserTitle(activity.transcriptPath, normalizeCursorHistoryLine).catch(
        () => undefined,
      );
      if (!title) {
        continue;
      }
      seen.add(nativeId);
      const timestamp = new Date(activity.updatedAt).toISOString();
      threads.push(
        ThreadSummarySchema.parse({
          id: prefixedThreadId(this.name, nativeId),
          provider: this.name,
          title,
          createdAt: timestamp,
          updatedAt: timestamp,
          state: this.hookRunning(nativeId) ? "running" : "idle",
          source: "cursor-ide",
          messageCount: 0,
        }),
      );
    }
    return threads;
  }

  /**
   * Ingest an editor lifecycle event forwarded from ~/.cursor/hooks.json.
   * Tracks live-vs-idle per conversation, caches the transcript path the IDE
   * reports, and pokes any active mirror so appended lines surface immediately
   * instead of on the next poll tick.
   */
  notifyHookEvent(event: ProviderHookEvent): void {
    const nativeId = event.nativeThreadId;
    if (!/^[A-Za-z0-9._-]+$/.test(nativeId)) {
      return;
    }
    const transcriptPath =
      event.transcriptPath?.startsWith("/") && event.transcriptPath.endsWith(".jsonl")
        ? event.transcriptPath
        : undefined;
    const previous = this.hookActivity.get(nativeId);
    const running = HOOK_IDLE_EVENTS.has(event.hookEventName)
      ? false
      : HOOK_RUNNING_EVENTS.has(event.hookEventName)
        ? true
        : (previous?.running ?? false);
    this.hookActivity.set(nativeId, {
      running,
      transcriptPath: transcriptPath ?? previous?.transcriptPath,
      updatedAt: Date.now(),
    });
    for (const poke of this.watchPokes.get(nativeId) ?? []) {
      poke();
    }
    relayDebugLog("agent_provider.cursor.hook_event", {
      hookEventName: event.hookEventName,
      nativeThreadId: nativeId,
      running,
    });
  }

  private hookRunning(nativeThreadId: string): boolean {
    const activity = this.hookActivity.get(nativeThreadId);
    if (!activity?.running) {
      return false;
    }
    if (Date.now() - activity.updatedAt > HOOK_ACTIVITY_TTL_MS) {
      return false;
    }
    return true;
  }

  isThreadActive(nativeThreadId: string): boolean {
    return this.hookRunning(nativeThreadId);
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
    if (newest) {
      return newest.path;
    }
    // Fall back to the transcript path the IDE reported over hooks (covers
    // transcripts stored outside the scanned projects layout).
    return this.hookActivity.get(nativeThreadId)?.transcriptPath;
  }

  async watchThread(input: ProviderWatchInput): Promise<(() => void) | undefined> {
    const path = await this.findTranscript(input.nativeThreadId);
    if (!path) {
      return undefined;
    }

    const watcher = await watchNormalizedHistory({
      path,
      normalize: normalizeCursorHistoryLine,
      emit: input.emit,
      pollMs: this.watchPollMs,
      onError: (error) => {
        relayDebugLog("agent_provider.cursor.watch_failed", {
          error: error instanceof Error ? error.message : String(error),
          nativeThreadId: input.nativeThreadId,
        });
      },
    });
    const pokes = this.watchPokes.get(input.nativeThreadId) ?? new Set<() => void>();
    pokes.add(watcher.poke);
    this.watchPokes.set(input.nativeThreadId, pokes);
    let stopped = false;
    const dispose = () => {
      if (stopped) {
        return;
      }
      stopped = true;
      watcher.dispose();
      pokes.delete(watcher.poke);
      if (pokes.size === 0) {
        this.watchPokes.delete(input.nativeThreadId);
      }
      this.watchDisposers.delete(dispose);
    };
    this.watchDisposers.add(dispose);
    return dispose;
  }

  async runTurn(input: ProviderRunInput): Promise<void> {
    if (!this.legacyTurns) {
      await this.runAcpTurn(input);
      return;
    }
    await this.runLegacyTurn(input);
  }

  private async runAcpTurn(input: ProviderRunInput): Promise<void> {
    let runKey = input.nativeThreadId || `pending-${(this.nextEphemeralKey += 1)}`;
    let session = this.acpSessions.get(runKey);
    if (session && session.model !== input.model) {
      await session.shutdown();
      this.acpSessions.delete(runKey);
      session = undefined;
    }
    session ??= new CursorAcpSession({
      binary: this.binary,
      cwd: input.workspacePath,
      env: this.env,
      model: input.model,
      nativeSessionId: input.nativeThreadId || undefined,
    });
    this.acpSessions.set(runKey, session);
    const emit: ProviderTurnEmit = (event) => {
      if (event.type === "native.id" && event.nativeThreadId && event.nativeThreadId !== runKey) {
        this.acpSessions.delete(runKey);
        runKey = event.nativeThreadId;
        this.acpSessions.set(runKey, session);
      }
      input.emit(event);
    };
    await session.runTurn(input.prompt, emit);
  }

  private async runLegacyTurn(input: ProviderRunInput): Promise<void> {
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
    this.legacyRunning.set(runKey, child);
    const emit: ProviderTurnEmit = (event) => {
      // Rekey the running map once the CLI reveals the real chat id so that
      // interrupt() works for brand-new threads too.
      if (event.type === "native.id" && event.nativeThreadId !== runKey) {
        this.legacyRunning.delete(runKey);
        runKey = event.nativeThreadId;
        this.legacyRunning.set(runKey, child);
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
        this.legacyRunning.delete(runKey);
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
    if (isSyntheticCursorQuestionSkip(record)) {
      emit({
        type: "turn.failed",
        error:
          "Cursor legacy headless mode fabricated a skipped-question response. No user answered; retry through ACP.",
      });
      return true;
    }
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
    const session = this.acpSessions.get(nativeThreadId);
    if (session) {
      return await session.interrupt();
    }
    const child = this.legacyRunning.get(nativeThreadId);
    if (!child) {
      return false;
    }
    return child.kill("SIGINT");
  }

  async shutdown(): Promise<void> {
    for (const dispose of this.watchDisposers) {
      dispose();
    }
    for (const session of this.acpSessions.values()) {
      await session.shutdown();
    }
    this.acpSessions.clear();
    for (const child of this.legacyRunning.values()) {
      child.kill();
    }
    this.legacyRunning.clear();
  }
}

export function isSyntheticCursorQuestionSkip(value: unknown): boolean {
  return containsString(value, SYNTHETIC_QUESTION_SKIP, new WeakSet<object>());
}

function containsString(value: unknown, needle: string, seen: WeakSet<object>): boolean {
  if (typeof value === "string") {
    return value.includes(needle);
  }
  if (!value || typeof value !== "object") {
    return false;
  }
  if (seen.has(value)) {
    return false;
  }
  seen.add(value);
  const values = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
  return values.some((entry) => containsString(entry, needle, seen));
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
