import {
  PROTOCOL_VERSION,
  client,
  methods,
  ndJsonStream,
  type ClientConnection,
  type ClientContext,
  type ContentBlock,
  type InitializeResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import { relayDebugLog } from "../debug-log.js";
import type { ProviderTurnEmit } from "./types.js";

const execFileAsync = promisify(execFile);
const AUTH_TIMEOUT_MS = 10_000;
const LATE_UPDATE_DRAIN_MS = 250;

type CursorAcpSessionOptions = {
  binary: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  model?: string;
  nativeSessionId?: string;
};

type CursorAskQuestionRequest = {
  toolCallId?: string;
  title?: string;
  questions?: Array<{
    id?: string;
    prompt?: string;
    options?: Array<{ id?: string; label?: string }>;
    allowMultiple?: boolean;
  }>;
};

type CursorCreatePlanRequest = {
  toolCallId?: string;
  name?: string;
  overview?: string;
  plan?: string;
  todos?: Array<{ id?: string; content?: string; status?: string }>;
};

type CursorTodoRequest = {
  todos?: Array<{ id?: string; content?: string; status?: string }>;
};

type CursorTaskRequest = {
  toolCallId?: string;
  description?: string;
  prompt?: string;
  subagentType?: unknown;
  model?: string;
  agentId?: string;
  durationMs?: number;
  status?: string;
};

type CursorGenerateImageRequest = {
  toolCallId?: string;
  description?: string;
  filePath?: string;
  referenceImagePaths?: string[];
};

/**
 * One long-lived Cursor ACP process owns one controllable session. IDE-owned
 * sessions remain read-only mirrors; `session/load` succeeds only for sessions
 * Cursor exposes through ACP.
 */
export class CursorAcpSession {
  private readonly options: CursorAcpSessionOptions;
  private child: ChildProcessWithoutNullStreams | undefined;
  private connection: ClientConnection | undefined;
  private context: ClientContext | undefined;
  private initializeResult: InitializeResponse | undefined;
  private sessionId: string | undefined;
  private emit: ProviderTurnEmit | undefined;
  private finalText = "";
  private suppressUpdates = false;
  private readonly toolTitles = new Map<string, string>();

  constructor(options: CursorAcpSessionOptions) {
    this.options = options;
  }

  get nativeSessionId() {
    return this.sessionId;
  }

  get model() {
    return this.options.model;
  }

  async runTurn(prompt: string, emit: ProviderTurnEmit): Promise<string> {
    this.emit = emit;
    this.finalText = "";
    try {
      await this.ensureStarted();
      const sessionId = await this.ensureSession();
      const response = await this.context!.request(methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: prompt }],
      });
      // Cursor can flush extension notifications immediately after the prompt
      // response. Keep the emit sink alive briefly so todos/tasks/images do not
      // disappear at the turn boundary.
      await new Promise((resolve) => setTimeout(resolve, LATE_UPDATE_DRAIN_MS));
      if (response.stopReason === "refusal" || response.stopReason === "cancelled") {
        emit({
          type: "turn.failed",
          error: `Cursor ACP turn stopped: ${response.stopReason}.`,
        });
      } else {
        emit({ type: "turn.completed", result: this.finalText });
      }
      return sessionId;
    } catch (error) {
      emit({ type: "turn.failed", error: cursorAcpError(error) });
      if (!this.sessionId) {
        await this.shutdown();
      }
      return this.sessionId ?? this.options.nativeSessionId ?? "";
    } finally {
      this.emit = undefined;
    }
  }

  async interrupt(): Promise<boolean> {
    if (!this.context || !this.sessionId) {
      return false;
    }
    await this.context.notify(methods.agent.session.cancel, {
      sessionId: this.sessionId,
    });
    return true;
  }

  async shutdown(): Promise<void> {
    this.connection?.close();
    this.connection = undefined;
    this.context = undefined;
    this.child?.kill();
    this.child = undefined;
  }

  private async ensureStarted(): Promise<void> {
    if (this.context && this.child && this.child.exitCode === null) {
      return;
    }
    await assertCursorAuthenticated(this.options.binary, this.options.env);
    const argv = [...(this.options.model ? ["--model", this.options.model] : []), "acp"];
    const child = spawn(this.options.binary, argv, {
      cwd: this.options.cwd,
      env: this.options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stderr.on("data", (chunk: Buffer) => {
      relayDebugLog("agent_provider.cursor_acp.stderr", {
        text: chunk.toString("utf8").slice(0, 800),
      });
    });
    child.once("exit", (code) => {
      relayDebugLog("agent_provider.cursor_acp.exited", {
        code,
        sessionId: this.sessionId,
      });
      this.connection?.close(new Error(`cursor-agent acp exited with code ${code ?? "unknown"}.`));
      this.connection = undefined;
      this.context = undefined;
    });

    const app = client({ name: "agent-relay" })
      .onNotification(methods.client.session.update, ({ params }) => {
        this.handleSessionUpdate(params);
      })
      .onRequest(methods.client.session.requestPermission, ({ params }) =>
        this.handlePermissionRequest(params),
      )
      .onRequest("cursor/ask_question", asCursorRequest<CursorAskQuestionRequest>, ({ params }) =>
        this.handleAskQuestion(params),
      )
      .onRequest("cursor/create_plan", asCursorRequest<CursorCreatePlanRequest>, ({ params }) =>
        this.handleCreatePlan(params),
      )
      .onRequest("cursor/update_todos", asCursorRequest<CursorTodoRequest>, ({ params }) => {
        this.handleTodoUpdate(params);
        return {};
      })
      .onNotification("cursor/update_todos", asCursorRequest<CursorTodoRequest>, ({ params }) =>
        this.handleTodoUpdate(params),
      )
      .onRequest("cursor/task", asCursorRequest<CursorTaskRequest>, ({ params }) => {
        this.handleTask(params);
        return {};
      })
      .onNotification("cursor/task", asCursorRequest<CursorTaskRequest>, ({ params }) =>
        this.handleTask(params),
      )
      .onRequest(
        "cursor/generate_image",
        asCursorRequest<CursorGenerateImageRequest>,
        ({ params }) => {
          this.handleGeneratedImage(params);
          return {};
        },
      )
      .onNotification(
        "cursor/generate_image",
        asCursorRequest<CursorGenerateImageRequest>,
        ({ params }) => this.handleGeneratedImage(params),
      );

    const stream = ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );
    const connection = app.connect(stream);
    this.connection = connection;
    this.context = connection.agent;
    this.initializeResult = await this.context.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        _meta: { parameterizedModelPicker: true },
      },
      clientInfo: {
        name: "agent-relay",
        title: "Agent Relay",
        version: "1.4.0",
      },
    });
    await withTimeout(
      this.context.request(methods.agent.authenticate, {
        methodId: "cursor_login",
      }),
      AUTH_TIMEOUT_MS,
      "Cursor ACP authentication timed out. Run `cursor-agent login` first.",
    );
  }

  private async ensureSession(): Promise<string> {
    if (this.sessionId) {
      return this.sessionId;
    }
    if (this.options.nativeSessionId) {
      if (this.initializeResult?.agentCapabilities?.loadSession !== true) {
        throw new Error("Cursor ACP does not advertise session/load support.");
      }
      this.suppressUpdates = true;
      try {
        await this.context!.request(methods.agent.session.load, {
          cwd: this.options.cwd,
          mcpServers: [],
          sessionId: this.options.nativeSessionId,
        });
      } catch (error) {
        throw new Error(
          `Cursor session ${this.options.nativeSessionId} is an IDE mirror or legacy session and cannot be loaded through ACP: ${cursorAcpError(error)}`,
        );
      } finally {
        this.suppressUpdates = false;
      }
      this.sessionId = this.options.nativeSessionId;
      return this.sessionId;
    }

    const response = await this.context!.request(methods.agent.session.new, {
      cwd: this.options.cwd,
      mcpServers: [],
    });
    this.sessionId = response.sessionId;
    this.emit?.({ type: "native.id", nativeThreadId: response.sessionId });
    return response.sessionId;
  }

  private handleSessionUpdate(notification: SessionNotification) {
    if (this.suppressUpdates || (this.sessionId && notification.sessionId !== this.sessionId)) {
      return;
    }
    const update = notification.update;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        this.emitContent(update.content, false);
        return;
      case "agent_thought_chunk":
        this.emitContent(update.content, true);
        return;
      case "tool_call":
        this.toolTitles.set(update.toolCallId, update.title);
        this.emitTool(update);
        return;
      case "tool_call_update":
        this.emitTool({
          ...update,
          title: update.title ?? this.toolTitles.get(update.toolCallId) ?? "Cursor tool",
        });
        return;
      case "plan":
        this.emit?.({
          type: "status.message",
          role: "status",
          kind: "plan",
          content: formatAcpPlan(update.entries),
          details: { entries: update.entries },
        });
        return;
      case "plan_update":
      case "plan_removed":
      case "available_commands_update":
      case "current_mode_update":
      case "config_option_update":
      case "session_info_update":
      case "usage_update":
      case "user_message_chunk":
        return;
    }
  }

  private emitContent(content: ContentBlock, reasoning: boolean) {
    if (content.type === "text") {
      if (reasoning) {
        this.emit?.({ type: "reasoning.delta", text: content.text });
      } else {
        this.finalText += content.text;
        this.emit?.({ type: "assistant.delta", text: content.text });
      }
      return;
    }
    if (content.type === "image") {
      this.emit?.({
        type: "status.message",
        role: "tool",
        kind: "toolActivity",
        content: "Cursor generated an image",
        details: {
          mimeType: content.mimeType,
          provider: "cursor",
          uri: content.uri,
        },
      });
    }
  }

  private emitTool(tool: {
    toolCallId: string;
    title: string;
    kind?: string | null;
    status?: string | null;
    content?: unknown;
    locations?: unknown;
    rawInput?: unknown;
    rawOutput?: unknown;
  }) {
    this.emit?.({
      type: "status.message",
      role: "tool",
      kind: acpToolMessageKind(tool.kind),
      content: tool.title,
      details: {
        callId: tool.toolCallId,
        content: tool.content,
        input: tool.rawInput,
        locations: tool.locations,
        output: tool.rawOutput,
        provider: "cursor",
        status: tool.status,
        toolKind: tool.kind,
      },
    });
  }

  private async handlePermissionRequest(
    request: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    const emit = this.emit;
    if (!emit) {
      return { outcome: { outcome: "cancelled" } };
    }
    return await new Promise<RequestPermissionResponse>((resolve) => {
      const approvalId = `cursor-acp-permission:${request.sessionId}:${request.toolCall.toolCallId}`;
      emit({
        type: "approval.request",
        approvalId,
        content: request.toolCall.title ?? "Cursor tool permission",
        details: {
          approvalId,
          approvalKind: "commandExecution",
          availableOptions: request.options,
          command: request.toolCall.title,
          input: request.toolCall.rawInput,
          provider: "cursor",
          toolKind: request.toolCall.kind,
        },
        resolve: (decision) => {
          if (decision === "cancel") {
            resolve({ outcome: { outcome: "cancelled" } });
            return;
          }
          const preferredKind =
            decision === "approve-for-session"
              ? "allow_always"
              : decision === "approve"
                ? "allow_once"
                : "reject_once";
          const option =
            request.options.find((candidate) => candidate.kind === preferredKind) ??
            request.options.find((candidate) =>
              decision === "approve" || decision === "approve-for-session"
                ? candidate.kind.startsWith("allow")
                : candidate.kind.startsWith("reject"),
            );
          resolve(
            option
              ? {
                  outcome: {
                    outcome: "selected",
                    optionId: option.optionId,
                  },
                }
              : { outcome: { outcome: "cancelled" } },
          );
        },
      });
    });
  }

  private async handleAskQuestion(request: CursorAskQuestionRequest): Promise<unknown> {
    const emit = this.emit;
    if (!emit) {
      return { outcome: "cancelled" };
    }
    const requestId = `cursor-acp-question:${this.sessionId ?? "pending"}:${request.toolCallId ?? Date.now()}`;
    const questions = (request.questions ?? []).flatMap((question, index) => {
      const prompt = nonEmptyString(question.prompt);
      if (!prompt) {
        return [];
      }
      return [
        {
          id: nonEmptyString(question.id) ?? `question_${index + 1}`,
          header: request.title,
          question: prompt,
          options: (question.options ?? []).flatMap((option) => {
            const label = nonEmptyString(option.label);
            return label ? [{ label, description: nonEmptyString(option.id) }] : [];
          }),
        },
      ];
    });
    return await new Promise((resolve) => {
      emit({
        type: "input.request",
        requestId,
        questions,
        resolve: (decision, answers = []) => {
          if (decision === "cancel" || decision === "deny") {
            resolve({ outcome: "cancelled" });
            return;
          }
          resolve({
            outcome: "answered",
            answers: questions.map((question, index) => {
              const source = request.questions?.[index];
              const answer = answers[index] ?? "";
              const option = source?.options?.find(
                (candidate) => candidate.id === answer || candidate.label === answer,
              );
              return {
                questionId: question.id,
                selectedOptionIds: option?.id ? [option.id] : [],
              };
            }),
          });
        },
      });
    });
  }

  private async handleCreatePlan(request: CursorCreatePlanRequest): Promise<unknown> {
    const emit = this.emit;
    if (!emit) {
      return { outcome: "cancelled" };
    }
    const plan = [request.overview, request.plan]
      .filter((value): value is string => Boolean(value?.trim()))
      .join("\n\n");
    if (plan) {
      emit({
        type: "status.message",
        role: "status",
        kind: "plan",
        content: plan,
        details: { name: request.name, todos: request.todos },
      });
    }
    return await new Promise((resolve) => {
      emit({
        type: "input.request",
        requestId: `cursor-acp-plan:${this.sessionId ?? "pending"}:${request.toolCallId ?? Date.now()}`,
        questions: [
          {
            id: "plan_decision",
            header: request.name ?? "Cursor plan",
            question: plan || "Implement this plan?",
            options: [{ label: "Implement" }, { label: "Reject" }],
          },
        ],
        resolve: (decision, answers = []) => {
          if (decision === "cancel" || decision === "deny" || answers[0] === "Reject") {
            resolve({ outcome: "rejected" });
          } else {
            resolve({ outcome: "accepted" });
          }
        },
      });
    });
  }

  private handleTodoUpdate(request: CursorTodoRequest) {
    const todos = request.todos ?? [];
    this.emit?.({
      type: "status.message",
      role: "status",
      kind: "plan",
      content: todos
        .map((todo) => `${todo.status === "completed" ? "✓" : "•"} ${todo.content ?? ""}`)
        .join("\n"),
      details: { todos },
    });
  }

  private handleTask(request: CursorTaskRequest) {
    this.emit?.({
      type: "status.message",
      role: "tool",
      kind: "subagentAction",
      content: request.description ?? "Cursor subagent",
      details: { ...request, provider: "cursor" },
    });
  }

  private handleGeneratedImage(request: CursorGenerateImageRequest) {
    this.emit?.({
      type: "status.message",
      role: "tool",
      kind: "toolActivity",
      content: request.description ?? "Cursor generated image",
      details: { ...request, provider: "cursor" },
    });
  }
}

async function assertCursorAuthenticated(binary: string, env: NodeJS.ProcessEnv) {
  let output = "";
  try {
    const result = await execFileAsync(binary, ["status"], {
      env,
      timeout: 10_000,
    });
    output = `${result.stdout}\n${result.stderr}`;
  } catch (error) {
    output = cursorAcpError(error);
  }
  if (/not logged in|authentication required/i.test(output)) {
    throw new Error(
      "Cursor Agent is not authenticated. Run `cursor-agent login` on the Mac, then retry.",
    );
  }
}

function asCursorRequest<T>(value: unknown): T {
  return (value && typeof value === "object" ? value : {}) as T;
}

function acpToolMessageKind(kind: string | null | undefined) {
  switch (kind) {
    case "execute":
      return "commandExecution";
    case "edit":
    case "delete":
    case "move":
      return "fileChange";
    case "fetch":
      return "webSearch";
    default:
      return "toolActivity";
  }
}

function formatAcpPlan(entries: Array<{ content: string; status: string }>) {
  return entries
    .map((entry) => `${entry.status === "completed" ? "✓" : "•"} ${entry.content}`)
    .join("\n");
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function cursorAcpError(error: unknown) {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
