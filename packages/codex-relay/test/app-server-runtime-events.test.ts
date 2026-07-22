import { describe, expect, it, vi } from "vitest";

import {
  StreamThreadRunEventSchema,
  ThreadSummarySchema,
  type StreamThreadRunEvent,
} from "../src/api-schema.js";
import type { AppServerNotification, AppServerTurn } from "../src/app-server.js";
import {
  createAppServerRuntimeEventMapper,
  createAppServerRuntimeEventProjectionState,
} from "../src/app-server-runtime-events.js";
import type { RuntimeEventDraft } from "../src/runtime-event-projector.js";
import { appendMessageWithId } from "../src/thread-store.js";

describe("app-server runtime event projection", () => {
  it("projects thread, turn, item, delta, plan, goal, and terminal notifications once", () => {
    const { mapper, state } = createFixture(["thread-1"]);
    const now = Date.now() / 1000;
    const projected: RuntimeEventDraft[] = [];
    const send = (notification: AppServerNotification) => {
      const events = mapper.projectNotification(notification);
      projected.push(...events);
      return events;
    };

    send({
      method: "thread/status/changed",
      params: { status: { type: "active" }, threadId: "thread-1" },
    });
    send({
      method: "thread/goal/updated",
      params: {
        goal: {
          threadId: "thread-1",
          objective: "Finish projection",
          status: "active",
          tokenBudget: null,
          tokensUsed: 12,
          timeUsedSeconds: 3,
          createdAt: now,
          updatedAt: now,
        },
        threadId: "thread-1",
      },
    });
    send({ method: "turn/started", params: { threadId: "thread-1", turnId: "turn-1" } });
    send({
      method: "item/started",
      params: {
        item: {
          id: "command-1",
          type: "commandExecution",
          command: "echo hi",
          status: "inProgress",
        },
        threadId: "thread-1",
        turnId: "turn-1",
      },
    });
    send({
      method: "item/completed",
      params: {
        item: {
          id: "command-1",
          type: "commandExecution",
          command: "echo hi",
          aggregatedOutput: "hi",
          exitCode: 0,
          status: "completed",
        },
        threadId: "thread-1",
        turnId: "turn-1",
      },
    });
    send({
      method: "item/agentMessage/delta",
      params: {
        delta: "Hello",
        itemId: "assistant-1",
        threadId: "thread-1",
        turnId: "turn-1",
      },
    });
    const cumulativeDelta = {
      method: "item/agentMessage/delta",
      params: {
        delta: "Hello world",
        itemId: "assistant-1",
        threadId: "thread-1",
        turnId: "turn-1",
      },
    } satisfies AppServerNotification;
    const normalized = send(cumulativeDelta);
    expect(eventPayload(normalized[0])).toMatchObject({ delta: " world" });
    send({
      method: "turn/plan/updated",
      params: {
        explanation: "Do the work",
        plan: [{ step: "Implement", status: "in_progress" }],
        threadId: "thread-1",
        turnId: "turn-1",
      },
    });
    send({
      method: "item/completed",
      params: {
        item: { id: "assistant-1", type: "agentMessage", text: "Hello world" },
        threadId: "thread-1",
        turnId: "turn-1",
      },
    });
    send({
      method: "turn/completed",
      params: { status: "completed", threadId: "thread-1", turnId: "turn-1" },
    });

    for (const event of projected) {
      expect(event.eventId).toMatch(/^app-server:/);
      expect(StreamThreadRunEventSchema.safeParse(event.payload).success).toBe(true);
    }
    expect(projected.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        "thread.state.changed",
        "thread.goal.updated",
        "thread.message.created",
        "thread.message.delta",
        "thread.message.completed",
      ]),
    );
    expect(state.activeTurnIdsByThreadId.has("thread-1")).toBe(false);
    expect(state.threads.get("thread-1")).toMatchObject({
      goal: { objective: "Finish projection" },
      lastResult: "Hello world",
      state: "completed",
    });
    expect(state.messagesByThreadId.get("thread-1")?.map((message) => message.id)).toEqual([
      "command-1",
      "assistant-1",
      expect.stringMatching(/^plan-/),
    ]);
  });

  it("does not drop consecutive identical incremental delta chunks", () => {
    const { mapper, state } = createFixture(["thread-delta"]);
    mapper.projectNotification({
      method: "turn/started",
      params: { threadId: "thread-delta", turnId: "turn-delta" },
    });
    const notification = {
      method: "item/agentMessage/delta",
      params: {
        delta: "ha",
        itemId: "assistant-delta",
        threadId: "thread-delta",
        turnId: "turn-delta",
      },
    } satisfies AppServerNotification;

    const first = mapper.projectNotification(notification);
    const second = mapper.projectNotification(notification);

    expect(eventPayload(first[0])).toMatchObject({ delta: "ha" });
    expect(eventPayload(second[0])).toMatchObject({ delta: "ha" });
    expect(first[0]?.eventId).not.toBe(second[0]?.eventId);
    expect(state.messagesByThreadId.get("thread-delta")?.[0]?.content).toBe("haha");
  });

  it("reuses the local user message when app-server echoes its canonical item", () => {
    const { mapper, state } = createFixture(["thread-user"]);
    appendMessageWithId(state.messagesByThreadId, "thread-user", "local-user", {
      role: "user",
      content: "Run the tests",
    });
    mapper.registerLocalUserMessage("thread-user", {
      id: "local-user",
      content: "Run the tests",
    });
    mapper.projectNotification({
      method: "turn/started",
      params: { threadId: "thread-user", turnId: "turn-user" },
    });
    const canonicalItem = {
      id: "canonical-user",
      type: "userMessage",
      content: [{ type: "text", text: "Run the tests", text_elements: [] }],
    };

    const started = mapper.projectNotification({
      method: "item/started",
      params: {
        item: canonicalItem,
        threadId: "thread-user",
        turnId: "turn-user",
      },
    });
    const completed = mapper.projectNotification({
      method: "item/completed",
      params: {
        item: canonicalItem,
        threadId: "thread-user",
        turnId: "turn-user",
      },
    });

    expect(started).toEqual([]);
    expect(completed).toEqual([]);
    expect(state.messagesByThreadId.get("thread-user")).toEqual([
      expect.objectContaining({
        id: "canonical-user",
        content: "Run the tests",
        details: expect.objectContaining({ replacesMessageId: "local-user" }),
      }),
    ]);
  });

  it("routes approvals for every thread and rejects only unsupported relay-private methods", async () => {
    const { mapper, rejectRequest, state } = createFixture(["thread-a", "thread-b"], {
      rejectUnsupportedRequests: true,
    });

    const approvalEvents = await mapper.projectRequest({
      id: 11,
      method: "item/commandExecution/requestApproval",
      params: {
        command: "pnpm test",
        threadId: "thread-a",
        turnId: "turn-a",
      },
    });
    const inputEvents = await mapper.projectRequest({
      id: 12,
      method: "item/tool/requestUserInput",
      params: {
        questions: [{ id: "scope", question: "Which scope?" }],
        threadId: "thread-b",
        turnId: "turn-b",
      },
    });
    const malformed = await mapper.projectRequest({
      id: 13,
      method: "item/fileChange/requestApproval",
      params: { reason: "Missing routing metadata" },
    });
    const duplicate = await mapper.projectRequest({
      id: 11,
      method: "item/commandExecution/requestApproval",
      params: {
        command: "pnpm test",
        threadId: "thread-a",
        turnId: "turn-a",
      },
    });

    expect(approvalEvents.map((event) => event.type)).toEqual(["thread.message.created"]);
    expect(inputEvents.map((event) => event.type)).toEqual(["thread.input_request.created"]);
    expect(malformed).toEqual([]);
    expect(duplicate).toEqual([]);
    expect(rejectRequest).not.toHaveBeenCalled();
    expect(state.pendingApprovals.get("approval-11")).toMatchObject({
      requestId: 11,
      threadId: "thread-a",
    });
    expect(state.pendingApprovals.get("approval-12")).toMatchObject({
      kind: "structuredUserInput",
      requestId: 12,
      threadId: "thread-b",
    });
    expect(state.messagesByThreadId.get("thread-a")).toHaveLength(1);
    expect(state.messagesByThreadId.get("thread-b") ?? []).toHaveLength(0);

    await mapper.projectRequest({ id: 99, method: "account/login", params: {} });
    expect(rejectRequest).toHaveBeenCalledWith(
      99,
      -32601,
      "account/login is not supported by Agent Relay mobile yet.",
    );
  });

  it("does not reject unknown requests in the shared Desktop runtime", async () => {
    const { mapper, rejectRequest } = createFixture(["thread-shared"]);

    expect(
      await mapper.projectRequest({ id: 100, method: "desktop/futureRequest", params: {} }),
    ).toEqual([]);
    expect(rejectRequest).not.toHaveBeenCalled();
  });

  it("uses the same stable event ids for turn snapshots and raw notifications", () => {
    const turn: AppServerTurn = {
      id: "turn-snapshot",
      items: [{ id: "assistant-snapshot", type: "agentMessage", text: "snapshot result" }],
      status: "completed",
      error: null,
      startedAt: 100,
      completedAt: 101,
    };
    const snapshotFixture = createFixture(["thread-snapshot"]);
    const snapshotEvents = snapshotFixture.mapper.projectTurnSnapshot("thread-snapshot", turn);

    const rawFixture = createFixture(["thread-snapshot"]);
    const rawEvents = [
      ...rawFixture.mapper.projectNotification({
        method: "turn/started",
        params: { threadId: "thread-snapshot", turn, turnId: turn.id },
      }),
      ...rawFixture.mapper.projectNotification({
        method: "item/completed",
        params: { item: turn.items[0], threadId: "thread-snapshot", turnId: turn.id },
      }),
      ...rawFixture.mapper.projectNotification({
        method: "turn/completed",
        params: {
          status: turn.status,
          threadId: "thread-snapshot",
          turn,
          turnId: turn.id,
        },
      }),
    ];

    expect(snapshotEvents.map((event) => event.eventId)).toEqual(
      rawEvents.map((event) => event.eventId),
    );
    expect(snapshotFixture.mapper.projectTurnSnapshot("thread-snapshot", turn)).toEqual([]);
    expect(snapshotFixture.state.messagesByThreadId.get("thread-snapshot")).toHaveLength(1);
  });

  it("turns a terminal turn without output into persistent error events", () => {
    const { mapper, state } = createFixture(["thread-empty"]);
    mapper.projectNotification({
      method: "turn/started",
      params: { threadId: "thread-empty", turnId: "turn-empty" },
    });

    const terminalEvents = mapper.projectNotification({
      method: "turn/completed",
      params: { status: "completed", threadId: "thread-empty", turnId: "turn-empty" },
    });

    expect(terminalEvents.map((event) => event.type)).toEqual([
      "thread.message.created",
      "thread.error",
    ]);
    expect(state.threads.get("thread-empty")).toMatchObject({
      lastError: "Codex finished this turn without returning a plan or response.",
      state: "failed",
    });
    expect(eventPayload(terminalEvents[1])).toMatchObject({
      error: { code: "codex_empty_response" },
    });
  });
});

function createFixture(threadIds: string[], options: { rejectUnsupportedRequests?: boolean } = {}) {
  const rejectRequest = vi.fn<(requestId: number, code: number, message: string) => Promise<void>>(
    async () => undefined,
  );
  const appServer = { rejectRequest };
  const threads = new Map(
    threadIds.map((threadId) => [
      threadId,
      ThreadSummarySchema.parse({
        id: threadId,
        title: threadId,
        createdAt: "2026-07-22T00:00:00.000Z",
        updatedAt: "2026-07-22T00:00:00.000Z",
        state: "idle",
        messageCount: 0,
      }),
    ]),
  );
  const state = createAppServerRuntimeEventProjectionState({
    appServer: appServer as never,
    rejectUnsupportedRequests: options.rejectUnsupportedRequests,
    runtimeId: "shared-runtime",
    threads,
  });
  return { mapper: createAppServerRuntimeEventMapper(state), rejectRequest, state };
}

function eventPayload(event: RuntimeEventDraft | undefined) {
  return StreamThreadRunEventSchema.parse(event?.payload) as StreamThreadRunEvent;
}
