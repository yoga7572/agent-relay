import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ClaudeProvider } from "../src/agent-providers/claude.js";
import { CursorProvider } from "../src/agent-providers/cursor.js";
import {
  cleanUserMessageText,
  cleanUserTitleText,
  dedupeConsecutiveHistory,
} from "../src/agent-providers/session-files.js";
import {
  parsePrefixedThreadId,
  prefixedThreadId,
  type AgentProvider,
  type ProviderRunInput,
} from "../src/agent-providers/types.js";
import { createApp } from "../src/app.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { force: true, recursive: true }));
  return dir;
}

describe("prefixed thread ids", () => {
  it("round-trips provider thread ids", () => {
    expect(prefixedThreadId("claude", "abc-123")).toBe("claude:abc-123");
    expect(parsePrefixedThreadId("claude:abc-123")).toEqual({
      provider: "claude",
      nativeId: "abc-123",
    });
    expect(parsePrefixedThreadId("cursor:u-1")).toEqual({ provider: "cursor", nativeId: "u-1" });
  });

  it("cleans system wrappers out of user titles", () => {
    expect(cleanUserTitleText("<user_query>修复登录跳转</user_query>")).toBe("修复登录跳转");
    expect(
      cleanUserTitleText("<timestamp>Monday, Jul 20, 2026, 2:30 PM</timestamp>继续做切片"),
    ).toBe("继续做切片");
    expect(cleanUserTitleText("[Image] <image_files>a.png</image_files> 看看这个报错")).toBe(
      "看看这个报错",
    );
    expect(cleanUserTitleText("plain prompt")).toBe("plain prompt");
  });

  it("preserves message formatting while deduping Cursor retries", () => {
    const wrapped = [
      "<timestamp>Monday, Jul 20, 2026, 5:24 PM (UTC+8)</timestamp>",
      "<user_query>",
      "1. cpa 升级",
      "2. Part4 继续",
      "</user_query>",
    ].join("\n");
    const content = cleanUserMessageText(wrapped);
    expect(content).toBe("1. cpa 升级\n2. Part4 继续");
    expect(
      dedupeConsecutiveHistory([
        { role: "user", content },
        { role: "user", content },
        { role: "assistant", content: "收到" },
        { role: "assistant", content: "收到" },
      ]),
    ).toEqual([
      { role: "user", content },
      { role: "assistant", content: "收到" },
      { role: "assistant", content: "收到" },
    ]);
  });

  it("rejects non-provider ids", () => {
    expect(parsePrefixedThreadId("thread-1")).toBeUndefined();
    expect(parsePrefixedThreadId("0199a-uuid-like")).toBeUndefined();
    expect(parsePrefixedThreadId("claude:")).toBeUndefined();
    expect(parsePrefixedThreadId("gemini:x")).toBeUndefined();
  });
});

describe("ClaudeProvider session store", () => {
  it("lists and reads sessions from ~/.claude/projects layout", async () => {
    const projectsDir = await makeTempDir("claude-projects-");
    const projectDir = join(projectsDir, "-Users-me-repo");
    await mkdir(projectDir, { recursive: true });
    const lines = [
      JSON.stringify({ type: "file-history-snapshot", messageId: "m0" }),
      JSON.stringify({
        type: "user",
        cwd: "/Users/me/repo",
        timestamp: "2026-07-20T02:00:00.000Z",
        message: { role: "user", content: "帮我修一个 bug" },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-07-20T02:00:05.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "好的，我看看。" }] },
      }),
      JSON.stringify({
        type: "assistant",
        isSidechain: true,
        message: { role: "assistant", content: [{ type: "text", text: "subagent noise" }] },
      }),
    ];
    await writeFile(join(projectDir, "6f9d2b1a.jsonl"), `${lines.join("\n")}\n`);

    const provider = new ClaudeProvider({ projectsDir });
    const threads = await provider.listThreads();
    expect(threads).toHaveLength(1);
    expect(threads[0]?.id).toBe("claude:6f9d2b1a");
    expect(threads[0]?.provider).toBe("claude");
    expect(threads[0]?.title).toBe("帮我修一个 bug");
    expect(threads[0]?.cwd).toBe("/Users/me/repo");

    const history = await provider.readThreadHistory("6f9d2b1a");
    expect(history?.messages).toEqual([
      {
        role: "user",
        kind: "chat",
        content: "帮我修一个 bug",
        createdAt: "2026-07-20T02:00:00.000Z",
      },
      {
        role: "assistant",
        kind: "chat",
        content: "好的，我看看。",
        createdAt: "2026-07-20T02:00:05.000Z",
        state: "completed",
      },
    ]);
    expect(await provider.readThreadHistory("missing")).toBeUndefined();
    expect(await provider.readThreadHistory("../escape")).toBeUndefined();
  });

  it("maps Claude Code thinking, tools, subagents, plans, and visible text", async () => {
    const projectsDir = await makeTempDir("claude-visible-");
    const projectDir = join(projectsDir, "-Users-me-repo");
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      join(projectDir, "claude-visible.jsonl"),
      [
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-07-20T10:00:00.000Z",
          message: {
            content: [
              { type: "thinking", thinking: "Need to inspect the repository." },
              { type: "tool_use", name: "Read", input: { file_path: "/tmp/CLAUDE.md" } },
              {
                type: "tool_use",
                name: "Bash",
                input: { command: "git status", description: "Check git state" },
              },
              {
                type: "tool_use",
                name: "Task",
                input: { description: "审计服务", prompt: "inspect" },
              },
              {
                type: "tool_use",
                name: "TodoWrite",
                input: { todos: [{ content: "运行测试", status: "in_progress" }] },
              },
              { type: "text", text: "Claude 可见正文。" },
            ],
          },
        }),
        "",
      ].join("\n"),
    );

    const provider = new ClaudeProvider({ projectsDir });
    const history = await provider.readThreadHistory("claude-visible");
    expect(
      history?.messages.map(({ role, kind, content, details }) => ({
        role,
        kind,
        content,
        label: details?.label,
      })),
    ).toEqual([
      {
        role: "reasoning",
        kind: "thinking",
        content: "Need to inspect the repository.",
        label: undefined,
      },
      {
        role: "tool",
        kind: "toolActivity",
        content: "CLAUDE.md",
        label: "Explored",
      },
      {
        role: "tool",
        kind: "commandExecution",
        content: "Check git state",
        label: undefined,
      },
      {
        role: "tool",
        kind: "subagentAction",
        content: "审计服务",
        label: undefined,
      },
      {
        role: "status",
        kind: "plan",
        content: "• 运行测试",
        label: undefined,
      },
      {
        role: "assistant",
        kind: "chat",
        content: "Claude 可见正文。",
        label: undefined,
      },
    ]);
  });
});

describe("CursorProvider session store", () => {
  it("lists and reads agent transcripts, deduping across projects", async () => {
    const projectsDir = await makeTempDir("cursor-projects-");
    const olderDir = join(projectsDir, "proj-a", "agent-transcripts", "uuid-1");
    const newerDir = join(projectsDir, "proj-b", "agent-transcripts", "uuid-1");
    await mkdir(olderDir, { recursive: true });
    await mkdir(newerDir, { recursive: true });
    const transcript = [
      JSON.stringify({
        role: "user",
        message: { content: [{ type: "text", text: "查一下测试为什么挂" }] },
      }),
      JSON.stringify({
        role: "assistant",
        message: { content: [{ type: "text", text: "看起来是路径问题。" }] },
      }),
    ].join("\n");
    await writeFile(join(olderDir, "uuid-1.jsonl"), transcript);
    // Ensure a strictly newer mtime for the duplicate copy.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFile(join(newerDir, "uuid-1.jsonl"), transcript);

    const provider = new CursorProvider({ projectsDir });
    const threads = await provider.listThreads();
    expect(threads).toHaveLength(1);
    expect(threads[0]?.id).toBe("cursor:uuid-1");
    expect(threads[0]?.provider).toBe("cursor");
    expect(threads[0]?.title).toBe("查一下测试为什么挂");
    expect(threads[0]?.source).toBe("proj-b");

    const history = await provider.readThreadHistory("uuid-1");
    expect(history?.messages).toEqual([
      { role: "user", kind: "chat", content: "查一下测试为什么挂", createdAt: undefined },
      {
        role: "assistant",
        kind: "chat",
        content: "看起来是路径问题。",
        state: "completed",
      },
    ]);
  });

  it("tails newly appended IDE transcript messages", async () => {
    const projectsDir = await makeTempDir("cursor-watch-");
    const transcriptDir = join(projectsDir, "proj", "agent-transcripts", "live-1");
    const transcriptPath = join(transcriptDir, "live-1.jsonl");
    await mkdir(transcriptDir, { recursive: true });
    await writeFile(
      transcriptPath,
      `${JSON.stringify({
        role: "user",
        message: { content: [{ type: "text", text: "<user_query>initial</user_query>" }] },
      })}\n`,
    );

    const provider = new CursorProvider({ projectsDir, watchPollMs: 10 });
    const received: Array<{ role: string; content: string }> = [];
    const dispose = await provider.watchThread({
      nativeThreadId: "live-1",
      emit(message) {
        received.push(message);
      },
    });
    expect(dispose).toBeTypeOf("function");

    const duplicateUser = JSON.stringify({
      role: "user",
      message: {
        content: [
          {
            type: "text",
            text: [
              "<timestamp>Monday, Jul 20, 2026, 5:24 PM (UTC+8)</timestamp>",
              "<user_query>",
              "继续执行",
              "</user_query>",
            ].join("\n"),
          },
        ],
      },
    });
    await appendFile(
      transcriptPath,
      [
        duplicateUser,
        duplicateUser,
        JSON.stringify({
          role: "assistant",
          message: { content: [{ type: "text", text: "正在处理" }] },
        }),
        "",
      ].join("\n"),
    );

    await waitUntil(() => received.length === 2);
    expect(received).toEqual([
      {
        role: "user",
        kind: "chat",
        content: "继续执行",
        createdAt: "2026-07-20T09:24:00.000Z",
      },
      { role: "assistant", kind: "chat", content: "正在处理", state: "completed" },
    ]);
    dispose?.();
    await provider.shutdown();
  });

  it("tracks IDE hook activity: running state, transcript fallback, and mirror poke", async () => {
    const projectsDir = await makeTempDir("cursor-hooks-");
    const transcriptDir = join(projectsDir, "proj", "agent-transcripts", "hooked-1");
    const transcriptPath = join(transcriptDir, "hooked-1.jsonl");
    await mkdir(transcriptDir, { recursive: true });
    await writeFile(
      transcriptPath,
      `${JSON.stringify({
        role: "user",
        message: { content: [{ type: "text", text: "<user_query>看下构建</user_query>" }] },
      })}\n`,
    );
    // Transcript outside the scanned projects layout, known only via hooks.
    const outsideDir = await makeTempDir("cursor-hooks-outside-");
    const outsidePath = join(outsideDir, "outside-1.jsonl");
    await writeFile(
      outsidePath,
      `${JSON.stringify({
        role: "user",
        message: { content: [{ type: "text", text: "<user_query>外部会话</user_query>" }] },
      })}\n`,
    );

    const provider = new CursorProvider({ projectsDir, watchPollMs: 60_000 });
    provider.notifyHookEvent({
      hookEventName: "beforeSubmitPrompt",
      nativeThreadId: "hooked-1",
      transcriptPath,
    });
    provider.notifyHookEvent({
      hookEventName: "postToolUse",
      nativeThreadId: "outside-1",
      transcriptPath: outsidePath,
    });

    const listed = await provider.listThreads();
    const hooked = listed.find((thread) => thread.id === "cursor:hooked-1");
    const outside = listed.find((thread) => thread.id === "cursor:outside-1");
    expect(hooked?.state).toBe("running");
    expect(outside?.state).toBe("running");
    expect(outside?.title).toBe("外部会话");
    expect(provider.isThreadActive("hooked-1")).toBe(true);

    // History for the hook-only thread resolves through the reported path.
    const outsideHistory = await provider.readThreadHistory("outside-1");
    expect(outsideHistory?.messages[0]?.content).toBe("外部会话");

    // stop flips the thread back to idle.
    provider.notifyHookEvent({ hookEventName: "stop", nativeThreadId: "outside-1" });
    expect(provider.isThreadActive("outside-1")).toBe(false);

    // With a glacial poll interval, only the hook poke can deliver this fast.
    const received: Array<{ role: string; content: string }> = [];
    const dispose = await provider.watchThread({
      nativeThreadId: "hooked-1",
      emit(message) {
        received.push(message);
      },
    });
    await appendFile(
      transcriptPath,
      `${JSON.stringify({
        role: "assistant",
        message: {
          content: [
            {
              type: "text",
              text: "构建通过\n\n两份调研报告已经整理完成，现在我需要给用户做个总结汇报。",
            },
          ],
        },
      })}\n`,
    );
    provider.notifyHookEvent({
      hookEventName: "afterAgentThought",
      nativeThreadId: "hooked-1",
      text: "两份调研报告已经整理完成，现在我需要给用户做个总结汇报。",
    });
    await waitUntil(() => received.length === 2);
    expect(received).toMatchObject([
      { role: "assistant", kind: "chat", content: "构建通过" },
      {
        role: "reasoning",
        kind: "thinking",
        content: "两份调研报告已经整理完成，现在我需要给用户做个总结汇报。",
      },
    ]);

    const history = await provider.readThreadHistory("hooked-1");
    expect(history?.messages.at(-2)).toMatchObject({
      role: "assistant",
      kind: "chat",
      content: "构建通过",
    });
    expect(history?.messages.at(-1)).toMatchObject({
      role: "reasoning",
      kind: "thinking",
      content: "两份调研报告已经整理完成，现在我需要给用户做个总结汇报。",
    });

    dispose?.();
    await provider.shutdown();
  });

  it("tracks Claude Code hook activity with PascalCase events and session_id transcripts", async () => {
    const projectsDir = await makeTempDir("claude-hooks-");
    const projectDir = join(projectsDir, "-tmp-proj");
    await mkdir(projectDir, { recursive: true });
    const transcriptPath = join(projectDir, "hooked-c1.jsonl");
    await writeFile(
      transcriptPath,
      `${JSON.stringify({
        type: "user",
        uuid: "u1",
        message: { role: "user", content: [{ type: "text", text: "跑一下测试" }] },
      })}\n`,
    );

    const provider = new ClaudeProvider({ projectsDir, watchPollMs: 60_000 });
    provider.notifyHookEvent({
      hookEventName: "PostToolUse",
      nativeThreadId: "hooked-c1",
      transcriptPath,
    });
    expect(provider.isThreadActive("hooked-c1")).toBe(true);

    const listed = await provider.listThreads();
    expect(listed.find((thread) => thread.id === "claude:hooked-c1")?.state).toBe("running");

    // Hook poke delivers appended lines despite a glacial poll interval.
    const received: Array<{ role: string; content: string }> = [];
    const dispose = await provider.watchThread({
      nativeThreadId: "hooked-c1",
      emit(message) {
        received.push(message);
      },
    });
    await appendFile(
      transcriptPath,
      `${JSON.stringify({
        type: "assistant",
        uuid: "a1",
        message: { role: "assistant", content: [{ type: "text", text: "测试全绿" }] },
      })}\n`,
    );
    provider.notifyHookEvent({ hookEventName: "PostToolUse", nativeThreadId: "hooked-c1" });
    await waitUntil(() => received.length === 1);
    expect(received[0]).toMatchObject({ role: "assistant", content: "测试全绿" });

    provider.notifyHookEvent({ hookEventName: "Stop", nativeThreadId: "hooked-c1" });
    expect(provider.isThreadActive("hooked-c1")).toBe(false);

    dispose?.();
    await provider.shutdown();
  });

  it("maps Cursor-visible text, thinking, tools, subagents, and plans", async () => {
    const projectsDir = await makeTempDir("cursor-visible-");
    const transcriptDir = join(projectsDir, "proj", "agent-transcripts", "visible-1");
    await mkdir(transcriptDir, { recursive: true });
    await writeFile(
      join(transcriptDir, "visible-1.jsonl"),
      [
        JSON.stringify({
          role: "assistant",
          message: {
            content: [
              { type: "text", text: "**Inspecting repository**\n\nI need to read the files." },
              { type: "tool_use", name: "ReadFile", input: { path: "/tmp/SKILL.md" } },
              {
                type: "tool_use",
                name: "Shell",
                input: { command: "git status", description: "Check git state" },
              },
              {
                type: "tool_use",
                name: "Subagent",
                input: { description: "审计升级差异", prompt: "inspect" },
              },
              {
                type: "tool_use",
                name: "TodoWrite",
                input: {
                  todos: [
                    { content: "读取仓库", status: "completed" },
                    { content: "运行测试", status: "in_progress" },
                  ],
                },
              },
            ],
          },
        }),
        JSON.stringify({
          role: "assistant",
          message: { content: [{ type: "text", text: "已完成仓库检查。" }] },
        }),
        "",
      ].join("\n"),
    );

    const provider = new CursorProvider({ projectsDir });
    const history = await provider.readThreadHistory("visible-1");
    expect(
      history?.messages.map(({ role, kind, content, details }) => ({
        role,
        kind,
        content,
        label: details?.label,
      })),
    ).toEqual([
      {
        role: "reasoning",
        kind: "thinking",
        content: "**Inspecting repository**\n\nI need to read the files.",
        label: undefined,
      },
      {
        role: "tool",
        kind: "toolActivity",
        content: "SKILL.md",
        label: "Explored",
      },
      {
        role: "tool",
        kind: "commandExecution",
        content: "Check git state",
        label: undefined,
      },
      {
        role: "tool",
        kind: "subagentAction",
        content: "审计升级差异",
        label: undefined,
      },
      {
        role: "status",
        kind: "plan",
        content: "✓ 读取仓库\n• 运行测试",
        label: undefined,
      },
      {
        role: "assistant",
        kind: "chat",
        content: "已完成仓库检查。",
        label: undefined,
      },
    ]);
  });
});

type FakeTurnScript = (input: ProviderRunInput) => void | Promise<void>;

function createFakeProvider(
  name: "claude" | "cursor",
  script: FakeTurnScript,
): AgentProvider & {
  interrupted: string[];
} {
  const interrupted: string[] = [];
  return {
    name,
    interrupted,
    async listThreads() {
      return [
        {
          id: prefixedThreadId(name, "disk-1"),
          provider: name,
          title: `${name} disk thread`,
          createdAt: "2026-07-20T00:00:00.000Z",
          updatedAt: "2026-07-20T00:00:00.000Z",
          state: "idle" as const,
          messageCount: 0,
        },
      ];
    },
    async readThreadHistory(nativeThreadId: string) {
      if (nativeThreadId !== "disk-1") {
        return undefined;
      }
      return {
        messages: [
          { role: "user" as const, content: "hello from disk" },
          { role: "assistant" as const, content: "disk reply" },
        ],
      };
    },
    async runTurn(input: ProviderRunInput) {
      await script(input);
    },
    async interrupt(nativeThreadId: string) {
      interrupted.push(nativeThreadId);
      return true;
    },
    async shutdown() {
      // no-op
    },
  };
}

describe("agent provider app integration", () => {
  it("merges provider threads into the thread list", async () => {
    const provider = createFakeProvider("claude", () => undefined);
    const app = createApp({ agentProviders: [provider] });

    const response = await app.request("/v1/threads");
    const body = await response.json();

    expect(response.status).toBe(200);
    const providerThread = body.threads.find(
      (thread: { id: string }) => thread.id === "claude:disk-1",
    );
    expect(providerThread).toBeDefined();
    expect(providerThread.provider).toBe("claude");
  });

  it("serves provider thread detail from persisted history", async () => {
    const provider = createFakeProvider("claude", () => undefined);
    const app = createApp({ agentProviders: [provider] });

    const response = await app.request("/v1/threads/claude:disk-1");
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.thread.provider).toBe("claude");
    expect(body.messages).toHaveLength(2);
    expect(body.messages[0].content).toBe("hello from disk");
    expect(body.messages[1].role).toBe("assistant");
  });

  it("404s unknown provider threads", async () => {
    const provider = createFakeProvider("claude", () => undefined);
    const app = createApp({ agentProviders: [provider] });

    const response = await app.request("/v1/threads/claude:nope");
    expect(response.status).toBe(404);
  });

  it("creates a pending provider thread via POST /v1/threads", async () => {
    const provider = createFakeProvider("cursor", () => undefined);
    const app = createApp({ agentProviders: [provider] });

    const response = await app.request("/v1/threads", {
      method: "POST",
      body: JSON.stringify({ provider: "cursor", title: "Cursor 新会话" }),
      headers: { "content-type": "application/json" },
    });
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.thread.provider).toBe("cursor");
    expect(body.thread.id.startsWith("cursor:pending-")).toBe(true);
    expect(body.thread.title).toBe("Cursor 新会话");
  });

  it("rejects buffered runs and prompt-on-create for provider threads", async () => {
    const provider = createFakeProvider("claude", () => undefined);
    const app = createApp({ agentProviders: [provider] });

    const createWithPrompt = await app.request("/v1/threads", {
      method: "POST",
      body: JSON.stringify({ provider: "claude", prompt: "hi" }),
      headers: { "content-type": "application/json" },
    });
    expect(createWithPrompt.status).toBe(400);
    expect((await createWithPrompt.json()).error.code).toBe("unsupported");

    const bufferedRun = await app.request("/v1/threads/claude:disk-1/runs", {
      method: "POST",
      body: JSON.stringify({ prompt: "hi" }),
      headers: { "content-type": "application/json" },
    });
    expect(bufferedRun.status).toBe(400);
    expect((await bufferedRun.json()).error.message).toContain("runs/stream");
  });

  it("streams a provider turn and swaps in the native thread id", async () => {
    const provider = createFakeProvider("claude", (input) => {
      expect(input.nativeThreadId).toBe("");
      input.emit({ type: "native.id", nativeThreadId: "native-9" });
      input.emit({ type: "assistant.delta", text: "你好" });
      input.emit({ type: "assistant.delta", text: "，世界" });
      input.emit({
        type: "status.message",
        role: "tool",
        kind: "toolActivity",
        content: "Read",
        details: { input: "{}" },
      });
      input.emit({ type: "turn.completed", result: "你好，世界" });
    });
    const app = createApp({ agentProviders: [provider] });

    const created = await app.request("/v1/threads", {
      method: "POST",
      body: JSON.stringify({ provider: "claude" }),
      headers: { "content-type": "application/json" },
    });
    const createdBody = await created.json();
    const pendingId = createdBody.thread.id as string;

    const response = await app.request(`/v1/threads/${pendingId}/runs/stream`, {
      method: "POST",
      body: JSON.stringify({ prompt: "打个招呼" }),
      headers: { "content-type": "application/json" },
    });
    const sse = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(sse).toContain("thread.message.created");
    expect(sse).toContain("thread.message.delta");
    expect(sse).toContain("thread.message.completed");
    expect(sse).toContain("你好");

    const list = await app.request("/v1/threads");
    const listBody = await list.json();
    const ids = listBody.threads.map((thread: { id: string }) => thread.id);
    expect(ids).toContain("claude:native-9");
    expect(ids).not.toContain(pendingId);

    const detail = await app.request("/v1/threads/claude:native-9");
    const detailBody = await detail.json();
    expect(detailBody.thread.state).toBe("completed");
    const assistant = detailBody.messages.find(
      (message: { role: string; content: string }) =>
        message.role === "assistant" && message.content === "你好，世界",
    );
    expect(assistant).toBeDefined();
  });

  it("passes the selected model and Skills to external providers", async () => {
    let captured: ProviderRunInput | undefined;
    const provider = createFakeProvider("claude", (input) => {
      captured = input;
      input.emit({ type: "turn.completed", result: "done" });
    });
    const app = createApp({ agentProviders: [provider] });
    const skillPath = "/tmp/skills/review/SKILL.md";

    const response = await app.request("/v1/threads/claude:disk-1/runs/stream", {
      method: "POST",
      body: JSON.stringify({
        model: "opus",
        prompt: `Please inspect this code\n\n[$review](${skillPath})`,
        skills: [{ name: "review", path: skillPath }],
      }),
      headers: { "content-type": "application/json" },
    });
    const sse = await response.text();

    expect(response.status).toBe(200);
    expect(captured?.model).toBe("opus");
    expect(captured?.prompt).toContain("<agent_relay_skills>");
    expect(captured?.prompt).toContain(`$review: read and follow ${skillPath}`);
    expect(sse).toContain("Please inspect this code");
    expect(sse).not.toContain("agent_relay_skills");
  });

  it("passively mirrors provider-owned transcript messages over SSE", async () => {
    const provider = createFakeProvider("cursor", () => undefined);
    provider.watchThread = async ({ emit }) => {
      queueMicrotask(() => {
        emit({ role: "assistant", content: "desktop cursor update" });
      });
      return () => undefined;
    };
    const app = createApp({ agentProviders: [provider] });

    const response = await app.request("/v1/threads/cursor:disk-1/runs/stream", {
      method: "POST",
      body: JSON.stringify({}),
      headers: { "content-type": "application/json" },
    });
    expect(response.status).toBe(200);
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    const decoder = new TextDecoder();
    let output = "";
    await waitUntil(async () => {
      const next = await reader!.read();
      output += decoder.decode(next.value, { stream: !next.done });
      return output.includes("desktop cursor update");
    });
    expect(output).toContain("thread.message.created");
    expect(output).toContain("desktop cursor update");
    await reader?.cancel();
  });

  it("routes provider approvals through the shared approvals endpoint", async () => {
    const decisions: string[] = [];
    const provider = createFakeProvider("claude", async (input) => {
      input.emit({ type: "native.id", nativeThreadId: "native-appr" });
      await new Promise<void>((resolve) => {
        input.emit({
          type: "approval.request",
          approvalId: "claude-req-1",
          content: "Use tool Bash",
          details: {
            approvalId: "claude-req-1",
            approvalKind: "commandExecution",
            command: "Bash",
          },
          resolve: (decision) => {
            decisions.push(decision);
            resolve();
          },
        });
      });
      input.emit({ type: "turn.completed", result: "done" });
    });
    const app = createApp({ agentProviders: [provider] });

    const created = await app.request("/v1/threads", {
      method: "POST",
      body: JSON.stringify({ provider: "claude" }),
      headers: { "content-type": "application/json" },
    });
    const pendingId = (await created.json()).thread.id as string;

    const streamPromise = app.request(`/v1/threads/${pendingId}/runs/stream`, {
      method: "POST",
      body: JSON.stringify({ prompt: "跑个命令" }),
      headers: { "content-type": "application/json" },
    });

    // Wait for the approval to become pending, then resolve it.
    let resolved = false;
    for (let attempt = 0; attempt < 50 && !resolved; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const approvalResponse = await app.request("/v1/approvals/claude-req-1", {
        method: "POST",
        body: JSON.stringify({ decision: "approve" }),
        headers: { "content-type": "application/json" },
      });
      resolved = approvalResponse.status === 200;
    }
    expect(resolved).toBe(true);

    const streamResponse = await streamPromise;
    const sse = await streamResponse.text();
    expect(decisions).toEqual(["approve"]);
    expect(sse).toContain("approvalRequest");
    expect(sse).toContain("thread.message.completed");
  });

  it("interrupts a provider thread", async () => {
    const provider = createFakeProvider("cursor", () => undefined);
    const app = createApp({ agentProviders: [provider] });

    // Materialize the disk thread in relay memory first.
    await app.request("/v1/threads/cursor:disk-1");
    const response = await app.request("/v1/threads/cursor:disk-1/runs/interrupt", {
      method: "POST",
      body: JSON.stringify({}),
      headers: { "content-type": "application/json" },
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.thread.state).toBe("completed");
    expect(provider.interrupted).toEqual(["disk-1"]);
  });

  it("ingests editor hook events through the guarded local endpoint", async () => {
    const events: Array<{ hookEventName: string; nativeThreadId: string }> = [];
    const provider = createFakeProvider("cursor", () => undefined);
    provider.notifyHookEvent = (event) => {
      events.push(event);
    };
    const app = createApp({ agentProviders: [provider], hookSecret: "local-secret" });
    const payload = JSON.stringify({
      conversation_id: "conv-9",
      hook_event_name: "afterAgentThought",
      transcript_path: "/tmp/conv-9.jsonl",
      workspace_roots: ["/tmp/repo"],
      text: "Need to summarize the result.",
    });

    // Wrong or missing secret is rejected without touching the provider.
    const denied = await app.request("/v1/hooks/cursor", {
      method: "POST",
      body: payload,
      headers: { "content-type": "application/json", "x-codex-relay-hook-secret": "nope" },
    });
    expect(denied.status).toBe(401);
    expect(events).toEqual([]);

    const accepted = await app.request("/v1/hooks/cursor", {
      method: "POST",
      body: payload,
      headers: {
        "content-type": "application/json",
        "x-codex-relay-hook-secret": "local-secret",
      },
    });
    expect(accepted.status).toBe(200);
    expect(events).toEqual([
      {
        hookEventName: "afterAgentThought",
        nativeThreadId: "conv-9",
        transcriptPath: "/tmp/conv-9.jsonl",
        workspaceRoots: ["/tmp/repo"],
        text: "Need to summarize the result.",
      },
    ]);

    // Providers without hook ingest respond 404 instead of crashing.
    const noIngest = await app.request("/v1/hooks/claude", {
      method: "POST",
      body: payload,
      headers: {
        "content-type": "application/json",
        "x-codex-relay-hook-secret": "local-secret",
      },
    });
    expect(noIngest.status).toBe(404);
  });

  it("keeps hook ingest disabled without a configured secret", async () => {
    const provider = createFakeProvider("cursor", () => undefined);
    const app = createApp({ agentProviders: [provider] });
    const response = await app.request("/v1/hooks/cursor", {
      method: "POST",
      body: JSON.stringify({ conversation_id: "x", hook_event_name: "stop" }),
      headers: { "content-type": "application/json" },
    });
    expect(response.status).toBe(404);
  });

  it("reports provider turn failures as thread errors", async () => {
    const provider = createFakeProvider("claude", (input) => {
      input.emit({ type: "turn.failed", error: "claude exploded" });
    });
    const app = createApp({ agentProviders: [provider] });

    const created = await app.request("/v1/threads", {
      method: "POST",
      body: JSON.stringify({ provider: "claude" }),
      headers: { "content-type": "application/json" },
    });
    const pendingId = (await created.json()).thread.id as string;

    const response = await app.request(`/v1/threads/${pendingId}/runs/stream`, {
      method: "POST",
      body: JSON.stringify({ prompt: "会失败的任务" }),
      headers: { "content-type": "application/json" },
    });
    const sse = await response.text();

    expect(sse).toContain("thread.error");
    expect(sse).toContain("claude exploded");
  });
});

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out after ${timeoutMs}ms.`);
}
