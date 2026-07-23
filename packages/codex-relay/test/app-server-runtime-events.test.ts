import { describe, expect, it, vi } from "vitest";

import {
  StreamThreadRunEventSchema,
  ThreadSummarySchema,
  type StreamThreadRunEvent,
} from "../src/api-schema.js";
import type { AppServerNotification, AppServerThread, AppServerTurn } from "../src/app-server.js";
import {
  createAppServerRuntimeEventMapper,
  createAppServerRuntimeEventProjectionState,
} from "../src/app-server-runtime-events.js";
import { createRelayStateStore } from "../src/relay-state-store.js";
import { RuntimeEventProjector, type RuntimeEventDraft } from "../src/runtime-event-projector.js";
import { appendMessageWithId } from "../src/thread-store.js";

describe("app-server runtime event projection", () => {
  it("tracks app-server thread settings without downgrading full-access Desktop tasks", () => {
    const { mapper } = createFixture(["thread-settings"]);
    const notification = {
      method: "thread/settings/updated",
      params: {
        threadId: "thread-settings",
        threadSettings: {
          approvalPolicy: "never",
          collaborationMode: { mode: "default", settings: {} },
          cwd: "/workspace",
          effort: "ultra",
          model: "gpt-5.6-sol",
          modelProvider: "proxy",
          sandboxPolicy: { type: "dangerFullAccess" },
          serviceTier: "priority",
        },
      },
    } satisfies AppServerNotification;

    const projected = mapper.projectNotification(notification);

    expect(eventPayload(projected[0])).toMatchObject({
      type: "thread.state.changed",
      thread: {
        approvalPolicy: "never",
        collaborationMode: "default",
        model: "gpt-5.6-sol",
        reasoningEffort: "ultra",
        runtimeMode: "full-access",
        sandboxMode: "danger-full-access",
        serviceTier: "priority",
      },
    });
    expect(mapper.projectNotification(notification)).toHaveLength(1);
  });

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
    expect(eventPayload(normalized[0])).toMatchObject({ delta: " world", offset: 5 });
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

    expect(eventPayload(first[1])).toMatchObject({ delta: "ha", offset: 0 });
    expect(eventPayload(second[0])).toMatchObject({ delta: "ha", offset: 2 });
    expect(first[1]?.eventId).not.toBe(second[0]?.eventId);
    expect(state.messagesByThreadId.get("thread-delta")?.[0]?.content).toBe("haha");
  });

  it("creates an unknown assistant item before publishing its first delta", () => {
    const { mapper } = createFixture(["thread-mid-item"]);

    const events = mapper.projectNotification({
      method: "item/agentMessage/delta",
      params: {
        delta: "first chunk",
        itemId: "assistant-mid-item",
        threadId: "thread-mid-item",
        turnId: "turn-mid-item",
      },
    });

    expect(events.map((event) => event.type)).toEqual([
      "thread.message.created",
      "thread.message.delta",
    ]);
    expect(eventPayload(events[0])).toMatchObject({
      message: { content: "", id: "assistant-mid-item", state: "streaming" },
    });
    expect(eventPayload(events[1])).toMatchObject({
      delta: "first chunk",
      messageId: "assistant-mid-item",
    });
  });

  it("streams reasoning summary and text deltas into one completed thinking message", () => {
    const { mapper, state } = createFixture(["thread-reasoning"]);
    mapper.projectNotification({
      method: "turn/started",
      params: { threadId: "thread-reasoning", turnId: "turn-reasoning" },
    });

    const started = mapper.projectNotification({
      method: "item/started",
      params: {
        item: { content: [], id: "reasoning-1", summary: [], type: "reasoning" },
        threadId: "thread-reasoning",
        turnId: "turn-reasoning",
      },
    });
    const partAdded = {
      method: "item/reasoning/summaryPartAdded",
      params: {
        itemId: "reasoning-1",
        summaryIndex: 0,
        threadId: "thread-reasoning",
        turnId: "turn-reasoning",
      },
    } satisfies AppServerNotification;
    expect(mapper.projectNotification(partAdded)).toEqual([]);
    expect(mapper.projectNotification(partAdded)).toEqual([]);

    const firstSummary = mapper.projectNotification({
      method: "item/reasoning/summaryTextDelta",
      params: {
        delta: "Need ",
        itemId: "reasoning-1",
        summaryIndex: 0,
        threadId: "thread-reasoning",
        turnId: "turn-reasoning",
      },
    });
    const secondSummaryChunk = mapper.projectNotification({
      method: "item/reasoning/summaryTextDelta",
      params: {
        delta: "context.",
        itemId: "reasoning-1",
        summaryIndex: 0,
        threadId: "thread-reasoning",
        turnId: "turn-reasoning",
      },
    });
    const repeatedSummaryChunk = mapper.projectNotification({
      method: "item/reasoning/summaryTextDelta",
      params: {
        delta: "context.",
        itemId: "reasoning-1",
        summaryIndex: 0,
        threadId: "thread-reasoning",
        turnId: "turn-reasoning",
      },
    });
    mapper.projectNotification({
      method: "item/reasoning/summaryPartAdded",
      params: {
        itemId: "reasoning-1",
        summaryIndex: 1,
        threadId: "thread-reasoning",
        turnId: "turn-reasoning",
      },
    });
    const secondSummary = mapper.projectNotification({
      method: "item/reasoning/summaryTextDelta",
      params: {
        delta: "Check tests.",
        itemId: "reasoning-1",
        summaryIndex: 1,
        threadId: "thread-reasoning",
        turnId: "turn-reasoning",
      },
    });
    const rawReasoning = mapper.projectNotification({
      method: "item/reasoning/textDelta",
      params: {
        contentIndex: 0,
        delta: "Raw trace.",
        itemId: "reasoning-1",
        threadId: "thread-reasoning",
        turnId: "turn-reasoning",
      },
    });
    const completedNotification = {
      method: "item/completed",
      params: {
        item: {
          content: ["Raw trace."],
          id: "reasoning-1",
          summary: ["Need context.context.", "Check tests."],
          type: "reasoning",
        },
        threadId: "thread-reasoning",
        turnId: "turn-reasoning",
      },
    } satisfies AppServerNotification;
    const completed = mapper.projectNotification(completedNotification);

    expect(eventPayload(started[0])).toMatchObject({
      message: { content: "", kind: "thinking", role: "reasoning", state: "streaming" },
      type: "thread.message.created",
    });
    expect(eventPayload(firstSummary[0])).toMatchObject({ delta: "Need ", offset: 0 });
    expect(eventPayload(secondSummaryChunk[0])).toMatchObject({ delta: "context.", offset: 5 });
    expect(eventPayload(repeatedSummaryChunk[0])).toMatchObject({
      delta: "context.",
      offset: 13,
    });
    expect(eventPayload(secondSummary[0])).toMatchObject({
      delta: "\n\nCheck tests.",
      offset: 21,
    });
    expect(eventPayload(rawReasoning[0])).toMatchObject({
      delta: "\n\nRaw trace.",
      offset: 35,
    });
    expect(eventPayload(completed[0])).toMatchObject({
      message: {
        content: "Need context.context.\n\nCheck tests.\n\nRaw trace.",
        kind: "thinking",
        state: "completed",
      },
      type: "thread.message.completed",
    });
    expect(mapper.projectNotification(completedNotification)).toEqual([]);
    expect(
      mapper.projectNotification({
        method: "item/reasoning/textDelta",
        params: {
          contentIndex: 0,
          delta: "late",
          itemId: "reasoning-1",
          threadId: "thread-reasoning",
          turnId: "turn-reasoning",
        },
      }),
    ).toEqual([]);
    expect(state.messagesByThreadId.get("thread-reasoning")).toEqual([
      expect.objectContaining({
        content: "Need context.context.\n\nCheck tests.\n\nRaw trace.",
        details: {
          content: ["Raw trace."],
          summary: ["Need context.context.", "Check tests."],
        },
        id: "reasoning-1",
        state: "completed",
      }),
    ]);
    const eventIds = [
      ...started,
      ...firstSummary,
      ...secondSummaryChunk,
      ...repeatedSummaryChunk,
      ...secondSummary,
      ...rawReasoning,
      ...completed,
    ].map((event) => event.eventId);
    expect(new Set(eventIds).size).toBe(eventIds.length);
  });

  it("persists and replays command, patch, MCP progress, and turn diff updates", async () => {
    const threadId = "thread-fine-grained";
    const turnId = "turn-fine-grained";
    const { mapper, state } = createFixture([threadId]);
    const store = await createRelayStateStore(":memory:");
    const projector = new RuntimeEventProjector({ store });
    const publish = async (notification: AppServerNotification) => {
      const drafts = mapper.projectNotification(notification);
      for (const draft of drafts) {
        await projector.publish(draft);
      }
      return drafts;
    };

    await publish({ method: "turn/started", params: { threadId, turnId } });
    await publish({
      method: "item/started",
      params: {
        item: {
          id: "command-live",
          type: "commandExecution",
          command: "printf haha",
          status: "inProgress",
        },
        threadId,
        turnId,
      },
    });
    await publish({
      method: "item/started",
      params: {
        item: { id: "file-live", type: "fileChange", changes: [], status: "inProgress" },
        threadId,
        turnId,
      },
    });
    await publish({
      method: "item/started",
      params: {
        item: {
          id: "mcp-live",
          type: "mcpToolCall",
          server: "github",
          tool: "search",
          status: "inProgress",
        },
        threadId,
        turnId,
      },
    });
    const afterSeq = await projector.latestSeq();

    const firstCommand = await publish({
      method: "item/commandExecution/outputDelta",
      params: { delta: "ha", itemId: "command-live", threadId, turnId },
    });
    const secondCommand = await publish({
      method: "item/commandExecution/outputDelta",
      params: { delta: "ha", itemId: "command-live", threadId, turnId },
    });
    const commandDeltaDrafts = [firstCommand, secondCommand];
    for (let index = 0; index < 100; index += 1) {
      commandDeltaDrafts.push(
        await publish({
          method: "item/commandExecution/outputDelta",
          params: { delta: ".", itemId: "command-live", threadId, turnId },
        }),
      );
    }
    const orphanCommandStarted = await publish({
      method: "item/commandExecution/outputDelta",
      params: { delta: "first", itemId: "command-without-start", threadId, turnId },
    });
    const orphanCommandContinued = await publish({
      method: "item/commandExecution/outputDelta",
      params: { delta: "second", itemId: "command-without-start", threadId, turnId },
    });
    await publish({
      method: "item/fileChange/patchUpdated",
      params: {
        changes: [
          {
            diff: "@@ -1 +1 @@\n-old\n+new",
            kind: { move_path: "src/new.ts", type: "update" },
            path: "src/old.ts",
          },
        ],
        itemId: "file-live",
        threadId,
        turnId,
      },
    });
    await publish({
      method: "item/mcpToolCall/progress",
      params: { itemId: "mcp-live", message: "Searching repositories", threadId, turnId },
    });
    await publish({
      method: "turn/diff/updated",
      params: { diff: "diff --git a/src/old.ts b/src/new.ts\nfirst", threadId, turnId },
    });
    const finalTurnDiff = "diff --git a/src/old.ts b/src/new.ts\nfinal";
    await publish({
      method: "turn/diff/updated",
      params: { diff: finalTurnDiff, threadId, turnId },
    });
    await publish({
      method: "item/completed",
      params: {
        item: {
          id: "command-live",
          type: "commandExecution",
          command: "printf haha",
          status: "completed",
        },
        threadId,
        turnId,
      },
    });
    await publish({
      method: "item/completed",
      params: {
        item: {
          id: "file-live",
          type: "fileChange",
          changes: [{ kind: { type: "update" }, path: "src/old.ts" }],
          status: "completed",
        },
        threadId,
        turnId,
      },
    });
    await publish({
      method: "item/completed",
      params: {
        item: {
          id: "mcp-live",
          type: "mcpToolCall",
          server: "github",
          tool: "search",
          status: "completed",
        },
        threadId,
        turnId,
      },
    });

    const replayed: Array<{ payload: StreamThreadRunEvent; seq: number }> = [];
    const subscription = await projector.subscribe({
      afterSeq,
      onEvent: (event) => {
        replayed.push({ payload: StreamThreadRunEventSchema.parse(event.payload), seq: event.seq });
      },
      threadId,
    });
    subscription.close();
    projector.dispose();

    expect(commandDeltaDrafts).toEqual(commandDeltaDrafts.map(() => []));
    expect(orphanCommandStarted).toMatchObject([
      {
        payload: {
          message: { details: { output: "first" }, id: "command-without-start" },
          type: "thread.message.created",
        },
        type: "thread.message.created",
      },
    ]);
    expect(orphanCommandContinued).toEqual([]);
    const replayedSeqs = replayed.map((event) => event.seq);
    expect(replayedSeqs).toEqual([...replayedSeqs].sort((left, right) => left - right));
    const replayedMessages = new Map(
      replayed.flatMap(({ payload }) =>
        payload.type === "thread.message.created" || payload.type === "thread.message.completed"
          ? [[payload.message.id, payload.message] as const]
          : [],
      ),
    );
    expect(replayedMessages.get("command-live")).toMatchObject({
      details: { output: `haha${".".repeat(100)}`, status: "completed" },
      state: "completed",
    });
    expect(replayedMessages.get("file-live")).toMatchObject({
      details: {
        changes: [
          {
            diff: "@@ -1 +1 @@\n-old\n+new",
            kind: "update",
            movePath: "src/new.ts",
            path: "src/old.ts",
          },
        ],
        patch: finalTurnDiff,
      },
      state: "completed",
    });
    expect(replayedMessages.get("mcp-live")).toMatchObject({
      details: { progress: "Searching repositories", status: "completed" },
      state: "completed",
    });
    expect(
      state.messagesByThreadId
        .get(threadId)
        ?.filter((message) => message.kind === "fileChange")
        .map((message) => message.id),
    ).toEqual(["file-live"]);
  });

  it("blocks an invalidated thread until an authoritative app-server reseed", async () => {
    const threadId = "thread-reseed";
    const turnId = "turn-reseed";
    const snapshot: AppServerThread = {
      createdAt: 1_753_142_400,
      cwd: "/tmp/project",
      id: threadId,
      modelProvider: "proxy",
      name: "Recovered thread",
      preview: "Recovered",
      source: "appServer",
      status: { type: "active" },
      turns: [
        {
          completedAt: null,
          id: turnId,
          items: [{ id: "assistant-1", text: "Hello", type: "agentMessage" }],
          startedAt: 1_753_142_401,
          status: { type: "inProgress" },
        },
      ],
      updatedAt: 1_753_142_402,
    };
    const readThread = vi.fn<
      (threadId: string, options: { includeTurns?: boolean }) => Promise<AppServerThread>
    >(async () => snapshot);
    const { mapper, state } = createFixture([threadId], { readThread });
    const failedNotification: AppServerNotification = {
      method: "item/agentMessage/delta",
      params: { delta: "lost", itemId: "assistant-1", threadId, turnId },
    };

    expect(mapper.projectNotification(failedNotification).length).toBeGreaterThan(0);
    expect(state.messagesByThreadId.get(threadId)?.[0]?.content).toBe("lost");
    mapper.invalidateThread(threadId);

    expect(() => mapper.projectNotification(failedNotification)).toThrow("requires a reseed");
    await mapper.reseedThread(threadId);

    expect(readThread).toHaveBeenCalledWith(threadId, { includeTurns: true });
    expect(state.activeTurnIdsByThreadId.get(threadId)).toBe(turnId);
    expect(state.messagesByThreadId.get(threadId)?.[0]).toEqual(
      expect.objectContaining({ content: "Hello", state: "streaming" }),
    );
    const recovered = mapper.projectNotification({
      method: "item/agentMessage/delta",
      params: { delta: "!", itemId: "assistant-1", threadId, turnId },
    });
    expect(eventPayload(recovered.at(-1))).toEqual(
      expect.objectContaining({ delta: "!", offset: 5, type: "thread.message.delta" }),
    );
    expect(state.messagesByThreadId.get(threadId)?.[0]?.content).toBe("Hello!");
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

  it("recovers user-message dedupe when the local registration was lost", () => {
    const { mapper, state } = createFixture(["thread-user-fallback"]);
    appendMessageWithId(state.messagesByThreadId, "thread-user-fallback", "user-local-fallback", {
      role: "user",
      content: "Continue on the phone",
    });
    mapper.projectNotification({
      method: "turn/started",
      params: { threadId: "thread-user-fallback", turnId: "turn-user-fallback" },
    });

    const completed = mapper.projectNotification({
      method: "item/completed",
      params: {
        item: {
          id: "canonical-user-fallback",
          type: "userMessage",
          content: [{ type: "text", text: "Continue on the phone", text_elements: [] }],
        },
        threadId: "thread-user-fallback",
        turnId: "turn-user-fallback",
      },
    });

    expect(completed).toEqual([]);
    expect(state.messagesByThreadId.get("thread-user-fallback")).toEqual([
      expect.objectContaining({
        id: "canonical-user-fallback",
        content: "Continue on the phone",
        details: expect.objectContaining({ replacesMessageId: "user-local-fallback" }),
        turnId: "turn-user-fallback",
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

function createFixture(
  threadIds: string[],
  options: {
    readThread?: (
      threadId: string,
      options: { includeTurns?: boolean },
    ) => Promise<AppServerThread>;
    rejectUnsupportedRequests?: boolean;
  } = {},
) {
  const rejectRequest = vi.fn<(requestId: number, code: number, message: string) => Promise<void>>(
    async () => undefined,
  );
  const appServer = { readThread: options.readThread, rejectRequest };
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
