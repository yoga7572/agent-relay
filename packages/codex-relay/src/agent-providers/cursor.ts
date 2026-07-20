import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { ThreadSummarySchema, type ThreadSummary } from "../api-schema.js";
import { relayDebugLog } from "../debug-log.js";
import {
  firstUserTitle,
  listJsonlFiles,
  listSubdirectories,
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
} from "./types.js";

const LIST_DEFAULT_LIMIT = 30;

function normalizeCursorHistoryLine(line: string): NormalizedHistoryEntry | undefined {
  const record = parseJsonLine(line);
  if (!record) {
    return undefined;
  }
  const role = record.role;
  if (role !== "user" && role !== "assistant") {
    return undefined;
  }
  const message = record.message;
  if (!message || typeof message !== "object") {
    return undefined;
  }
  const content = textFromContentBlocks((message as Record<string, unknown>).content);
  if (!content.trim()) {
    return undefined;
  }
  return { role, content };
}

export type CursorProviderOptions = {
  binary?: string;
  projectsDir?: string;
  env?: NodeJS.ProcessEnv;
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
  private readonly running = new Map<string, ChildProcess>();
  private nextEphemeralKey = 0;

  constructor(options: CursorProviderOptions = {}) {
    this.binary = options.binary ?? process.env.CURSOR_AGENT_BIN?.trim() ?? "cursor-agent";
    this.projectsDir = options.projectsDir ?? join(homedir(), ".cursor", "projects");
    this.env = options.env ?? process.env;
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
    const messages = await readNormalizedHistory(path, normalizeCursorHistoryLine);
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
    for (const child of this.running.values()) {
      child.kill();
    }
    this.running.clear();
  }
}

function safeJsonPreview(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}).slice(0, 400);
  } catch {
    return "";
  }
}
