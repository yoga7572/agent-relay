import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { ThreadSummarySchema, type ThreadSummary } from "../api-schema.js";
import { relayDebugLog } from "../debug-log.js";
import { HookActivityTracker } from "./hook-activity.js";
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

const STREAM_ARGS = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--include-partial-messages",
  "--permission-prompt-tool",
  "stdio",
] as const;

const LIST_DEFAULT_LIMIT = 30;
/** Claude Code hook events (PascalCase) that mean the agent loop is active. */
const HOOK_RUNNING_EVENTS: ReadonlySet<string> = new Set([
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Notification",
  "PreCompact",
  "SubagentStop",
]);
const HOOK_IDLE_EVENTS: ReadonlySet<string> = new Set(["Stop", "SessionEnd"]);
const STARTUP_TIMEOUT_MS = 20_000;
const WATCH_POLL_MS = 250;

type ClaudeChild = {
  child: ChildProcessWithoutNullStreams;
  nativeId: string;
  emit: ProviderTurnEmit | undefined;
  finishTurn: ((error?: string) => void) | undefined;
  initSeen: boolean;
  onInit: (() => void) | undefined;
  exited: boolean;
};

function normalizeClaudeHistoryLine(line: string): NormalizedHistoryEntry[] {
  const record = parseJsonLine(line);
  if (!record) {
    return [];
  }
  const type = record.type;
  if (type !== "user" && type !== "assistant") {
    return [];
  }
  // Sidechain entries belong to subagents, not the main conversation.
  if (record.isSidechain === true) {
    return [];
  }
  const message = record.message;
  if (!message || typeof message !== "object") {
    return [];
  }
  const createdAt = typeof record.timestamp === "string" ? record.timestamp : undefined;
  const rawContent = (message as Record<string, unknown>).content;
  if (type === "user") {
    const content = cleanUserMessageText(textFromContentBlocks(rawContent));
    return content ? [{ role: "user", kind: "chat", content, createdAt }] : [];
  }
  if (typeof rawContent === "string") {
    return rawContent.trim()
      ? [{ role: "assistant", kind: "chat", content: rawContent.trim(), createdAt }]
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
    const item = block as Record<string, unknown>;
    if (item.type === "text" && typeof item.text === "string" && item.text.trim()) {
      entries.push({
        role: "assistant",
        kind: "chat",
        content: item.text.trim(),
        createdAt,
        state: "completed",
      });
    } else if (
      item.type === "thinking" &&
      typeof item.thinking === "string" &&
      item.thinking.trim()
    ) {
      entries.push({
        role: "reasoning",
        kind: "thinking",
        content: item.thinking.trim(),
        createdAt,
        state: "completed",
      });
    } else if (item.type === "tool_use") {
      const toolEntry = normalizeClaudeToolUse(item, createdAt);
      if (toolEntry) {
        entries.push(toolEntry);
      }
    }
  }
  return entries;
}

export type ClaudeProviderOptions = {
  binary?: string;
  projectsDir?: string;
  env?: NodeJS.ProcessEnv;
  watchPollMs?: number;
};

export class ClaudeProvider implements AgentProvider {
  readonly name = "claude" as const;
  private readonly binary: string;
  private readonly projectsDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly watchPollMs: number;
  private readonly children = new Map<string, ClaudeChild>();
  private readonly watchDisposers = new Set<() => void>();
  private readonly hookActivity = new HookActivityTracker({
    provider: "claude",
    runningEvents: HOOK_RUNNING_EVENTS,
    idleEvents: HOOK_IDLE_EVENTS,
  });
  private nextEphemeralKey = 0;

  constructor(options: ClaudeProviderOptions = {}) {
    this.binary = options.binary ?? process.env.CLAUDE_BIN?.trim() ?? "claude";
    this.projectsDir = options.projectsDir ?? join(homedir(), ".claude", "projects");
    this.env = options.env ?? process.env;
    this.watchPollMs = options.watchPollMs ?? WATCH_POLL_MS;
  }

  async listThreads(limit = LIST_DEFAULT_LIMIT): Promise<ThreadSummary[]> {
    const projectDirs = await listSubdirectories(this.projectsDir);
    const files = (
      await Promise.all(projectDirs.map((name) => listJsonlFiles(join(this.projectsDir, name))))
    ).flat();
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const threads: ThreadSummary[] = [];
    const seen = new Set<string>();
    for (const file of files) {
      if (threads.length >= limit) {
        break;
      }
      if (seen.has(file.nativeId)) {
        continue;
      }
      seen.add(file.nativeId);
      const title = await firstUserTitle(file.path, normalizeClaudeHistoryLine);
      if (!title) {
        // Skip warm-up/snapshot-only session files with no real conversation.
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
          cwd: await this.threadCwd(file.path),
          source: "claude-projects",
          messageCount: 0,
        }),
      );
    }
    return threads;
  }

  /** Ingest a Claude Code settings-hook event forwarded by hook-forward.sh. */
  notifyHookEvent(event: ProviderHookEvent): void {
    this.hookActivity.notify(event);
  }

  isThreadActive(nativeThreadId: string): boolean {
    return this.hookActivity.isRunning(nativeThreadId);
  }

  private async threadCwd(path: string): Promise<string | undefined> {
    const history = await readFirstRecordWithCwd(path);
    return history;
  }

  async readThreadHistory(nativeThreadId: string): Promise<ProviderThreadHistory | undefined> {
    const path = await this.findTranscript(nativeThreadId);
    if (!path) {
      return undefined;
    }
    const messages = dedupeConsecutiveHistory(
      await readNormalizedHistory(path, normalizeClaudeHistoryLine),
    );
    return { messages };
  }

  private async findTranscript(nativeThreadId: string): Promise<string | undefined> {
    if (!/^[A-Za-z0-9._-]+$/.test(nativeThreadId)) {
      return undefined;
    }
    const projectDirs = await listSubdirectories(this.projectsDir);
    let newest: { path: string; mtimeMs: number } | undefined;
    for (const dirName of projectDirs) {
      const files = await listJsonlFiles(join(this.projectsDir, dirName));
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
    // Fall back to the transcript path Claude Code reported over hooks.
    return this.hookActivity.transcriptPath(nativeThreadId);
  }

  async watchThread(input: ProviderWatchInput): Promise<(() => void) | undefined> {
    const path = await this.findTranscript(input.nativeThreadId);
    if (!path) {
      return undefined;
    }
    const watcher = await watchNormalizedHistory({
      path,
      normalize: normalizeClaudeHistoryLine,
      emit: input.emit,
      pollMs: this.watchPollMs,
      onError: (error) => {
        relayDebugLog("agent_provider.claude.watch_failed", {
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

  async runTurn(input: ProviderRunInput): Promise<void> {
    const state = await this.ensureChild(input);
    if (state.emit) {
      throw new Error("A turn is already running on this Claude session.");
    }

    await new Promise<void>((resolvePromise) => {
      let settled = false;
      const finish = (error?: string) => {
        if (settled) {
          return;
        }
        settled = true;
        state.emit = undefined;
        state.finishTurn = undefined;
        if (error) {
          input.emit({ type: "turn.failed", error });
        }
        resolvePromise();
      };
      state.emit = input.emit;
      state.finishTurn = finish;

      const payload = {
        type: "user",
        message: {
          role: "user",
          content: [{ type: "text", text: input.prompt }],
        },
      };
      if (!this.writeLine(state, payload)) {
        finish("Claude session stdin is unavailable.");
      }
    });
  }

  private async ensureChild(input: ProviderRunInput): Promise<ClaudeChild> {
    const existing = input.nativeThreadId ? this.children.get(input.nativeThreadId) : undefined;
    if (existing && !existing.exited) {
      return existing;
    }
    if (existing) {
      this.children.delete(existing.nativeId);
    }

    const argv: string[] = [...STREAM_ARGS];
    if (input.model) {
      argv.push("--model", input.model);
    }
    if (input.nativeThreadId) {
      argv.push("--resume", input.nativeThreadId);
    }
    const child = spawn(this.binary, argv, {
      cwd: input.workspacePath,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const key = input.nativeThreadId || `pending-${(this.nextEphemeralKey += 1)}`;
    const state: ClaudeChild = {
      child,
      nativeId: key,
      emit: undefined,
      finishTurn: undefined,
      initSeen: false,
      onInit: undefined,
      exited: false,
    };
    this.children.set(key, state);
    this.attachReader(state, input.emit);
    child.once("exit", (code) => {
      state.exited = true;
      this.children.delete(state.nativeId);
      state.finishTurn?.(
        code === 0 ? undefined : `Claude process exited unexpectedly (code ${code ?? "unknown"}).`,
      );
    });

    await new Promise<void>((resolveInit) => {
      const timer = setTimeout(() => {
        state.onInit = undefined;
        resolveInit();
      }, STARTUP_TIMEOUT_MS);
      state.onInit = () => {
        clearTimeout(timer);
        state.onInit = undefined;
        resolveInit();
      };
    });
    if (state.exited) {
      throw new Error(
        "Claude exited during startup. Check `claude` auth (run `claude login`) and the --resume id.",
      );
    }
    return state;
  }

  private attachReader(state: ClaudeChild, initialEmit: ProviderTurnEmit) {
    const lines = createInterface({
      input: state.child.stdout,
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    lines.on("line", (line) => {
      const record = parseJsonLine(line);
      if (!record) {
        return;
      }
      this.handleRecord(state, record, initialEmit);
    });
    state.child.stderr.on("data", (chunk: Buffer) => {
      relayDebugLog("agent_provider.claude.stderr", {
        text: chunk.toString("utf8").slice(0, 400),
      });
    });
  }

  private handleRecord(
    state: ClaudeChild,
    record: Record<string, unknown>,
    initialEmit: ProviderTurnEmit,
  ) {
    const emit = state.emit ?? initialEmit;
    const type = record.type;

    if (type === "system" && record.subtype === "init") {
      const nativeId = typeof record.session_id === "string" ? record.session_id : "";
      if (nativeId && nativeId !== state.nativeId) {
        this.children.delete(state.nativeId);
        state.nativeId = nativeId;
        this.children.set(nativeId, state);
        emit({ type: "native.id", nativeThreadId: nativeId });
      }
      state.initSeen = true;
      state.onInit?.();
      return;
    }

    if (type === "stream_event") {
      const event =
        record.event && typeof record.event === "object"
          ? (record.event as Record<string, unknown>)
          : undefined;
      const delta =
        event?.delta && typeof event.delta === "object"
          ? (event.delta as Record<string, unknown>)
          : undefined;
      if (delta?.type === "text_delta" && typeof delta.text === "string") {
        emit({ type: "assistant.delta", text: delta.text });
      } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
        emit({ type: "reasoning.delta", text: delta.thinking });
      }
      return;
    }

    if (type === "assistant") {
      const message =
        record.message && typeof record.message === "object"
          ? (record.message as Record<string, unknown>)
          : undefined;
      const blocks = Array.isArray(message?.content) ? message.content : [];
      for (const block of blocks) {
        if (!block || typeof block !== "object") {
          continue;
        }
        const item = block as Record<string, unknown>;
        if (item.type === "tool_use") {
          emit({
            type: "status.message",
            role: "tool",
            kind: "toolActivity",
            content: `${String(item.name ?? "tool")}`,
            details: {
              callId: String(item.id ?? ""),
              input: safeJsonPreview(item.input),
            },
          });
        }
      }
      return;
    }

    if (type === "result") {
      const subtype = typeof record.subtype === "string" ? record.subtype : "success";
      const result = typeof record.result === "string" ? record.result : "";
      if (subtype === "success") {
        emit({ type: "turn.completed", result });
        state.finishTurn?.();
      } else {
        const error = typeof record.error === "string" ? record.error : `Claude turn ${subtype}.`;
        emit({ type: "turn.failed", error });
        state.finishTurn?.();
      }
      return;
    }

    if (type === "control_request") {
      this.handleControlRequest(state, record, emit);
    }
  }

  private handleControlRequest(
    state: ClaudeChild,
    record: Record<string, unknown>,
    emit: ProviderTurnEmit,
  ) {
    const requestId = String(record.request_id ?? "");
    const request =
      record.request && typeof record.request === "object"
        ? (record.request as Record<string, unknown>)
        : {};
    const subtype = String(request.subtype ?? "");
    if (subtype !== "can_use_tool") {
      this.respondControl(state, requestId, {
        behavior: "deny",
        message: "Unsupported control request.",
      });
      return;
    }
    const toolName = String(request.tool_name ?? "tool");
    const toolInput = request.input;
    const approvalId = `claude-${requestId}`;
    emit({
      type: "approval.request",
      approvalId,
      content: `Use tool ${toolName}`,
      details: {
        approvalId,
        approvalKind: "commandExecution",
        command: `${toolName} ${safeJsonPreview(toolInput)}`.trim(),
        reason: "Claude Code requests permission to use this tool.",
      },
      resolve: (decision) => {
        this.respondControl(
          state,
          requestId,
          decision === "approve" || decision === "approve-for-session"
            ? { behavior: "allow", updatedInput: toolInput }
            : { behavior: "deny", message: "Denied from Agent Relay mobile." },
        );
      },
    });
  }

  private respondControl(state: ClaudeChild, requestId: string, response: Record<string, unknown>) {
    this.writeLine(state, {
      type: "control_response",
      response: { subtype: "success", request_id: requestId, response },
    });
  }

  private writeLine(state: ClaudeChild, payload: unknown): boolean {
    if (state.exited || !state.child.stdin.writable) {
      return false;
    }
    try {
      state.child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  async interrupt(nativeThreadId: string): Promise<boolean> {
    const state = this.children.get(nativeThreadId);
    if (!state || state.exited) {
      return false;
    }
    return this.writeLine(state, {
      type: "control_request",
      request_id: `relay-interrupt-${Date.now()}`,
      request: { subtype: "interrupt" },
    });
  }

  async shutdown(): Promise<void> {
    for (const dispose of this.watchDisposers) {
      dispose();
    }
    for (const state of this.children.values()) {
      state.exited = true;
      try {
        state.child.stdin.end();
      } catch {
        // best effort
      }
      state.child.kill();
    }
    this.children.clear();
  }
}

function normalizeClaudeToolUse(
  item: Record<string, unknown>,
  createdAt: string | undefined,
): NormalizedHistoryEntry | undefined {
  const name = typeof item.name === "string" ? item.name : "";
  if (!name) {
    return undefined;
  }
  const input =
    item.input && typeof item.input === "object" && !Array.isArray(item.input)
      ? (item.input as Record<string, unknown>)
      : {};
  const path =
    stringValue(input.file_path) ?? stringValue(input.path) ?? stringValue(input.notebook_path);

  if (name === "Bash") {
    const command = stringValue(input.command) ?? "Command";
    return {
      role: "tool",
      kind: "commandExecution",
      content: stringValue(input.description) ?? command,
      createdAt,
      state: "completed",
      details: {
        command: stringValue(input.description) ?? command,
        rawCommand: command,
        provider: "claude",
        tool: name,
      },
    };
  }
  if (name === "Read" || name === "Grep" || name === "Glob") {
    const detail =
      (path ? basename(path) : undefined) ??
      stringValue(input.pattern) ??
      stringValue(input.glob_pattern) ??
      "search";
    return claudeActivity("Explored", detail, name, input, createdAt);
  }
  if (name === "Task" || name === "Agent") {
    return {
      role: "tool",
      kind: "subagentAction",
      content: stringValue(input.description) ?? "Claude subagent",
      createdAt,
      state: "completed",
      details: { provider: "claude", tool: name, input },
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
      createdAt,
      state: "completed",
      details: { provider: "claude", tool: name },
    };
  }
  if (name === "Edit" || name === "Write" || name === "NotebookEdit") {
    return {
      role: "tool",
      kind: "fileChange",
      content: path ? `Edited ${basename(path)}` : name,
      createdAt,
      state: "completed",
      details: {
        changes: path ? [{ kind: "modified", path }] : [],
        provider: "claude",
        tool: name,
      },
    };
  }
  if (name === "WebSearch" || name === "WebFetch") {
    const query = stringValue(input.query) ?? stringValue(input.url) ?? name;
    return {
      role: "tool",
      kind: "webSearch",
      content: query,
      createdAt,
      state: "completed",
      details: { provider: "claude", query, tool: name },
    };
  }
  return claudeActivity("Called", name, name, input, createdAt);
}

function claudeActivity(
  label: string,
  detail: string,
  tool: string,
  input: Record<string, unknown>,
  createdAt: string | undefined,
): NormalizedHistoryEntry {
  return {
    role: "tool",
    kind: "toolActivity",
    content: detail,
    createdAt,
    state: "completed",
    details: { detail, input, label, provider: "claude", tool },
  };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function safeJsonPreview(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}).slice(0, 400);
  } catch {
    return "";
  }
}

async function readFirstRecordWithCwd(path: string): Promise<string | undefined> {
  const { createReadStream } = await import("node:fs");
  const stream = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
  let scanned = 0;
  try {
    for await (const line of lines) {
      scanned += 1;
      const record = parseJsonLine(line);
      if (record && typeof record.cwd === "string" && record.cwd) {
        return record.cwd;
      }
      if (scanned >= 25) {
        return undefined;
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return undefined;
}
