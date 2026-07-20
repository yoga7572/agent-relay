import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CursorAcpSession } from "../src/agent-providers/cursor-acp.js";
import type { ProviderTurnEvent } from "../src/agent-providers/types.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

describe("CursorAcpSession", () => {
  it("streams ACP events and resolves permission, question, and plan requests", async () => {
    const fixture = await createFakeCursorAgent();
    const events: ProviderTurnEvent[] = [];
    const session = new CursorAcpSession({
      binary: fixture.binary,
      cwd: fixture.directory,
      env: { ...process.env, FAKE_ACP_LOG: fixture.logPath },
      model: "composer-test",
    });

    const nativeId = await session.runTurn("Build the feature", (event) => {
      events.push(event);
      if (event.type === "approval.request") {
        event.resolve("approve-for-session");
      } else if (event.type === "input.request") {
        event.resolve("approve", [event.requestId.includes("question") ? "Option B" : "Implement"]);
      }
    });

    expect(nativeId).toBe("acp-session-1");
    expect(events).toEqual(
      expect.arrayContaining([
        { type: "native.id", nativeThreadId: "acp-session-1" },
        { type: "reasoning.delta", text: "Thinking..." },
        { type: "assistant.delta", text: "Hello from ACP" },
        expect.objectContaining({
          type: "status.message",
          kind: "commandExecution",
          content: "Run tests",
        }),
        expect.objectContaining({
          type: "status.message",
          kind: "plan",
        }),
        expect.objectContaining({
          type: "status.message",
          kind: "subagentAction",
          content: "Inspect code",
        }),
        { type: "turn.completed", result: "Hello from ACP" },
      ]),
    );
    expect(events.filter((event) => event.type === "input.request")).toHaveLength(2);

    expect(await session.interrupt()).toBe(true);
    await session.shutdown();

    // The fake agent appends its request log asynchronously; under parallel
    // suite load the final lines can land shortly after shutdown resolves.
    let received: Array<Record<string, unknown>> = [];
    await vi.waitFor(async () => {
      received = (await readFile(fixture.logPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(received.some((entry) => entry.method === "session/prompt")).toBe(true);
      expect(received.some((entry) => entry.id === 100)).toBe(true);
    });
    expect(received).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          method: "session/prompt",
          params: expect.objectContaining({
            sessionId: "acp-session-1",
          }),
        }),
        expect.objectContaining({
          id: 100,
          result: {
            outcome: {
              outcome: "selected",
              optionId: "allow-always",
            },
          },
        }),
        expect.objectContaining({
          id: 101,
          result: {
            outcome: "answered",
            answers: [
              {
                questionId: "q1",
                selectedOptionIds: ["b"],
              },
            ],
          },
        }),
        expect.objectContaining({
          id: 102,
          result: { outcome: "accepted" },
        }),
        expect.objectContaining({
          method: "session/cancel",
          params: { sessionId: "acp-session-1" },
        }),
      ]),
    );
  });

  it("fails closed when an IDE transcript id cannot be loaded via ACP", async () => {
    const fixture = await createFakeCursorAgent();
    const events: ProviderTurnEvent[] = [];
    const session = new CursorAcpSession({
      binary: fixture.binary,
      cwd: fixture.directory,
      env: { ...process.env, FAKE_ACP_LOG: fixture.logPath },
      nativeSessionId: "ide-only-session",
    });

    await session.runTurn("Continue", (event) => events.push(event));

    expect(events.at(-1)).toEqual(
      expect.objectContaining({
        type: "turn.failed",
        error: expect.stringContaining("IDE mirror or legacy session"),
      }),
    );
    await session.shutdown();
  });
});

async function createFakeCursorAgent() {
  const directory = await mkdtemp(join(tmpdir(), "cursor-acp-fixture-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const binary = join(directory, "cursor-agent-fixture.mjs");
  const logPath = join(directory, "received.jsonl");
  await writeFile(
    binary,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv.includes("status")) {
  console.log("Logged in");
  process.exit(0);
}

const logPath = process.env.FAKE_ACP_LOG;
const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const log = (message) => {
  if (logPath) appendFileSync(logPath, JSON.stringify(message) + "\\n");
};
let promptRequestId;

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  log(message);
  if (message.method === "initialize") {
    write({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: false },
        },
        authMethods: [{ id: "cursor_login", name: "Cursor Login" }],
      },
    });
  } else if (message.method === "authenticate") {
    write({ jsonrpc: "2.0", id: message.id, result: {} });
  } else if (message.method === "session/new") {
    write({
      jsonrpc: "2.0",
      id: message.id,
      result: { sessionId: "acp-session-1" },
    });
  } else if (message.method === "session/load") {
    write({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32000, message: "Session not found" },
    });
  } else if (message.method === "session/prompt") {
    promptRequestId = message.id;
    const sessionId = message.params.sessionId;
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking..." },
        },
      },
    });
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Hello from ACP" },
        },
      },
    });
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tool-1",
          title: "Run tests",
          kind: "execute",
          status: "pending",
          rawInput: { command: "pnpm test" },
        },
      },
    });
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "plan",
          entries: [
            { content: "Run tests", priority: "high", status: "in_progress" },
          ],
        },
      },
    });
    write({
      jsonrpc: "2.0",
      id: 100,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: {
          toolCallId: "tool-1",
          title: "Run tests",
          kind: "execute",
          status: "pending",
          rawInput: { command: "pnpm test" },
        },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      },
    });
  } else if (message.id === 100 && message.result) {
    write({
      jsonrpc: "2.0",
      id: 101,
      method: "cursor/ask_question",
      params: {
        toolCallId: "question-1",
        title: "Choose",
        questions: [
          {
            id: "q1",
            prompt: "Which option?",
            options: [
              { id: "a", label: "Option A" },
              { id: "b", label: "Option B" },
            ],
          },
        ],
      },
    });
  } else if (message.id === 101 && message.result) {
    write({
      jsonrpc: "2.0",
      id: 102,
      method: "cursor/create_plan",
      params: {
        toolCallId: "plan-1",
        name: "Implementation plan",
        overview: "Implement the feature",
        plan: "1. Edit\\n2. Test",
      },
    });
  } else if (message.id === 102 && message.result) {
    write({
      jsonrpc: "2.0",
      method: "cursor/update_todos",
      params: {
        todos: [{ id: "t1", content: "Run tests", status: "in_progress" }],
      },
    });
    write({
      jsonrpc: "2.0",
      method: "cursor/task",
      params: {
        toolCallId: "task-1",
        description: "Inspect code",
        status: "completed",
      },
    });
    write({
      jsonrpc: "2.0",
      method: "cursor/generate_image",
      params: {
        toolCallId: "image-1",
        description: "Generated diagram",
        filePath: "/tmp/diagram.png",
      },
    });
    write({
      jsonrpc: "2.0",
      id: promptRequestId,
      result: { stopReason: "end_turn" },
    });
  }
});
`,
  );
  await chmod(binary, 0o755);
  return { binary, directory, logPath };
}
