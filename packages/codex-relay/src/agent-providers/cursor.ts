import { homedir } from "node:os";
import { basename, join } from "node:path";
import { ThreadSummarySchema, type ThreadSummary } from "../api-schema.js";
import { relayDebugLog } from "../debug-log.js";
import { CursorAcpSession } from "./cursor-acp.js";
import { HookActivityTracker } from "./hook-activity.js";
import {
  cleanUserMessageText,
  dedupeConsecutiveHistory,
  firstUserTitle,
  listJsonlFiles,
  listSubdirectories,
  parseJsonLine,
  readNormalizedHistory,
  splitFusedThinkingEntries,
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
/** Cursor hook events that mean the IDE agent loop is actively producing output. */
const HOOK_RUNNING_EVENTS: ReadonlySet<string> = new Set([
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
const HOOK_IDLE_EVENTS: ReadonlySet<string> = new Set(["stop", "sessionEnd"]);
const HOOK_THOUGHT_EVENTS: ReadonlySet<string> = new Set(["afterAgentThought"]);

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
 * (each thread is a <uuid>/<uuid>.jsonl transcript). Controllable turns use
 * Cursor's bidirectional ACP server exclusively; the pre-ACP `-p` print mode
 * was removed because its fabricated AskQuestion responses cannot represent
 * real user consent.
 */
export class CursorProvider implements AgentProvider {
  readonly name = "cursor" as const;
  private readonly binary: string;
  private readonly projectsDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly watchPollMs: number;
  private readonly acpSessions = new Map<string, CursorAcpSession>();
  private readonly watchDisposers = new Set<() => void>();
  private readonly hookActivity = new HookActivityTracker({
    provider: "cursor",
    runningEvents: HOOK_RUNNING_EVENTS,
    idleEvents: HOOK_IDLE_EVENTS,
    thoughtEvents: HOOK_THOUGHT_EVENTS,
  });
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
          state: this.hookActivity.isRunning(file.nativeId) ? "running" : "idle",
          source: file.projectName,
          messageCount: 0,
        }),
      );
    }

    // Hook-known conversations whose transcript lives outside projectsDir
    // (or was created after the scan) still deserve a list entry.
    for (const entry of this.hookActivity.entries()) {
      if (threads.length >= limit) {
        break;
      }
      if (seen.has(entry.nativeThreadId) || !entry.transcriptPath) {
        continue;
      }
      const title = await firstUserTitle(entry.transcriptPath, normalizeCursorHistoryLine).catch(
        () => undefined,
      );
      if (!title) {
        continue;
      }
      seen.add(entry.nativeThreadId);
      const timestamp = new Date(entry.updatedAt).toISOString();
      threads.push(
        ThreadSummarySchema.parse({
          id: prefixedThreadId(this.name, entry.nativeThreadId),
          provider: this.name,
          title,
          createdAt: timestamp,
          updatedAt: timestamp,
          state: this.hookActivity.isRunning(entry.nativeThreadId) ? "running" : "idle",
          source: "cursor-ide",
          messageCount: 0,
        }),
      );
    }
    return threads;
  }

  /** Ingest an editor lifecycle event forwarded from ~/.cursor/hooks.json. */
  notifyHookEvent(event: ProviderHookEvent): void {
    this.hookActivity.notify(event);
  }

  isThreadActive(nativeThreadId: string): boolean {
    return this.hookActivity.isRunning(nativeThreadId);
  }

  async readThreadHistory(nativeThreadId: string): Promise<ProviderThreadHistory | undefined> {
    const path = await this.findTranscript(nativeThreadId);
    if (!path) {
      return undefined;
    }
    const messages = dedupeConsecutiveHistory(
      await readNormalizedHistory(path, this.historyNormalizer(nativeThreadId)),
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
    return this.hookActivity.transcriptPath(nativeThreadId);
  }

  async watchThread(input: ProviderWatchInput): Promise<(() => void) | undefined> {
    const path = await this.findTranscript(input.nativeThreadId);
    if (!path) {
      return undefined;
    }

    const watcher = await watchNormalizedHistory({
      path,
      normalize: this.historyNormalizer(input.nativeThreadId),
      emit: input.emit,
      pollMs: this.watchPollMs,
      onError: (error) => {
        relayDebugLog("agent_provider.cursor.watch_failed", {
          error: error instanceof Error ? error.message : String(error),
          nativeThreadId: input.nativeThreadId,
        });
      },
    });
    const unregisterPoke = this.hookActivity.registerPoke(input.nativeThreadId, watcher.poke);
    let stopped = false;
    const dispose = () => {
      if (stopped) {
        return;
      }
      stopped = true;
      watcher.dispose();
      unregisterPoke();
      this.watchDisposers.delete(dispose);
    };
    this.watchDisposers.add(dispose);
    return dispose;
  }

  private historyNormalizer(nativeThreadId: string) {
    return (line: string): NormalizedHistoryEntry[] =>
      normalizeCursorHistoryLine(line).flatMap((entry) =>
        splitFusedThinkingEntries(entry, this.hookActivity.thoughts(nativeThreadId)),
      );
  }

  async runTurn(input: ProviderRunInput): Promise<void> {
    await this.runAcpTurn(input);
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

  async interrupt(nativeThreadId: string): Promise<boolean> {
    const session = this.acpSessions.get(nativeThreadId);
    if (session) {
      return await session.interrupt();
    }
    return false;
  }

  async shutdown(): Promise<void> {
    for (const dispose of this.watchDisposers) {
      dispose();
    }
    for (const session of this.acpSessions.values()) {
      await session.shutdown();
    }
    this.acpSessions.clear();
  }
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
