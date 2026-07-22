import { describe, expect, it, vi } from "vitest";

import {
  ChatMessageSchema,
  ThreadSummarySchema,
  type StreamThreadRunEvent,
} from "../src/api-schema.js";
import type { AppServerThread, AppServerTurn, CodexAppServerClient } from "../src/app-server.js";
import {
  createAppServerRuntimeEventMapper,
  createAppServerRuntimeEventProjectionState,
} from "../src/app-server-runtime-events.js";
import {
  attachProjectedThreadStream,
  runProjectedAppServerPrompt,
} from "../src/projected-app-server-runs.js";
import { createRelayStateStore } from "../src/relay-state-store.js";
import { RuntimeEventProjector, type RuntimeEventDraft } from "../src/runtime-event-projector.js";
import type { ThreadCommandSequencer } from "../src/thread-command-sequencer.js";

describe("projected app-server runs", () => {
  it("replays persisted events and closes an attached stream at the terminal event", async () => {
    const store = await createRelayStateStore(":memory:");
    const projector = new RuntimeEventProjector({ store });
    const thread = summary("thread-attach", "running");
    const message = ChatMessageSchema.parse({
      id: "assistant-attach",
      threadId: thread.id,
      role: "assistant",
      content: "hello",
      createdAt: "2026-07-22T00:00:00.000Z",
      state: "completed",
    });
    await projector.publish(
      eventDraft("event-message", {
        type: "thread.message.completed",
        thread,
        message,
      }),
    );
    await projector.publish(
      eventDraft("event-terminal", {
        type: "thread.state.changed",
        thread: { ...thread, state: "completed" },
      }),
    );
    const received: string[] = [];

    const attachment = await attachProjectedThreadStream({
      afterSeq: 0,
      projector,
      send: (event) => void received.push(event.type),
      threadId: thread.id,
    });
    await attachment.completion;

    expect(received).toEqual(["thread.message.completed", "thread.state.changed"]);
    expect(attachment.isClosed()).toBe(true);
    await projector.publish(
      eventDraft("event-after-close", {
        type: "thread.state.changed",
        thread: { ...thread, state: "running" },
      }),
    );
    await projector.flush();
    expect(received).toHaveLength(2);
  });

  it("publishes local user/state before startTurn and projects a direct terminal result", async () => {
    const completedTurn: AppServerTurn = {
      id: "turn-direct",
      items: [{ id: "assistant-direct", type: "agentMessage", text: "done" }],
      status: "completed",
      error: null,
      startedAt: 100,
      completedAt: 101,
    };
    const fixture = await createFixture({
      startTurn: vi.fn<() => Promise<AppServerTurn>>(async () => completedTurn),
    });
    const received: StreamThreadRunEvent[] = [];

    const run = await runProjectedAppServerPrompt({
      appServer: fixture.appServer as never,
      clientUserMessageId: "client-message-1",
      mapper: fixture.mapper,
      originClientId: "iphone",
      projector: fixture.projector,
      prompt: "Do the work",
      send: (event) => void received.push(event),
      threadId: fixture.threadId,
      workspacePath: "/tmp/projected-runs",
    });
    const result = await run.completion;

    expect(fixture.startTurn).toHaveBeenCalledTimes(1);
    expect(received.map((event) => event.type)).toEqual([
      "thread.message.created",
      "thread.state.changed",
      "thread.state.changed",
      "thread.message.completed",
      "thread.state.changed",
    ]);
    expect(received[0]).toMatchObject({
      message: { content: "Do the work", role: "user" },
    });
    expect(result).toMatchObject({ thread: { state: "completed" }, turnId: "turn-direct" });
    expect(fixture.state.messagesByThreadId.get(fixture.threadId)?.map((item) => item.id)).toEqual([
      expect.stringMatching(/^user-/),
      "assistant-direct",
    ]);
    const persisted = await fixture.store.listEventsAfter(0, { threadId: fixture.threadId });
    expect(persisted[0]).toMatchObject({ originClientId: "iphone" });
    expect(persisted.map((event) => event.type)).toEqual(received.map((event) => event.type));
  });

  it("closes a prompt stream after durably queueing it behind an active turn", async () => {
    const fixture = await createFixture({
      startTurn: vi.fn<() => Promise<AppServerTurn>>(async () => {
        throw new Error("queued input must not start immediately");
      }),
    });
    const received: StreamThreadRunEvent[] = [];
    const commandSequencer = {
      acceptCommand: vi.fn<ThreadCommandSequencer["acceptCommand"]>(async () => ({
        acceptedAs: "queued" as const,
        clientUserMessageId: "queued-client-message",
        createdAt: 1,
        idempotent: false,
        inputId: "queued-input",
        payload: { prompt: "Queue this" },
        runtimeId: "runtime-projected",
        status: "queued" as const,
        threadId: fixture.threadId,
        updatedAt: 1,
      })),
      getAcceptedCommand: vi.fn<ThreadCommandSequencer["getAcceptedCommand"]>(
        async () => undefined,
      ),
    };

    const run = await runProjectedAppServerPrompt({
      appServer: fixture.appServer as never,
      clientUserMessageId: "queued-client-message",
      commandSequencer: commandSequencer as never,
      mapper: fixture.mapper,
      projector: fixture.projector,
      prompt: "Queue this",
      send: (event) => void received.push(event),
      threadId: fixture.threadId,
      workspacePath: "/tmp/projected-runs",
    });
    await run.completion;

    expect(commandSequencer.acceptCommand).toHaveBeenCalledTimes(1);
    expect(fixture.startTurn).not.toHaveBeenCalled();
    expect(run.clientAttachment?.isClosed()).toBe(true);
    expect(received.at(-1)).toMatchObject({
      message: { content: "Queued after the active Codex turn.", role: "status" },
      type: "thread.message.created",
    });
  });

  it("rejects an idempotency key that belongs to another thread", async () => {
    const fixture = await createFixture({
      startTurn: vi.fn<() => Promise<AppServerTurn>>(async () => {
        throw new Error("must not start");
      }),
    });
    const commandSequencer = {
      getAcceptedCommand: vi.fn<ThreadCommandSequencer["getAcceptedCommand"]>(async () => ({
        acceptedAs: "start" as const,
        clientUserMessageId: "reused-client-message",
        createdAt: 1,
        idempotent: true,
        inputId: "existing-input",
        payload: { prompt: "original" },
        runtimeId: "runtime-projected",
        status: "completed" as const,
        threadId: "another-thread",
        updatedAt: 1,
      })),
    };

    await expect(
      runProjectedAppServerPrompt({
        appServer: fixture.appServer as never,
        clientUserMessageId: "reused-client-message",
        commandSequencer: commandSequencer as never,
        mapper: fixture.mapper,
        projector: fixture.projector,
        prompt: "Must not disappear",
        threadId: fixture.threadId,
        workspacePath: "/tmp/projected-runs",
      }),
    ).rejects.toThrow("already bound to thread another-thread");
    expect(fixture.startTurn).not.toHaveBeenCalled();
  });

  it("replays an older terminal event without closing the current run stream", async () => {
    const completedTurn: AppServerTurn = {
      id: "turn-after-replay",
      items: [{ id: "assistant-after-replay", type: "agentMessage", text: "current" }],
      status: "completed",
      error: null,
      startedAt: 100,
      completedAt: 101,
    };
    const fixture = await createFixture({
      startTurn: vi.fn<() => Promise<AppServerTurn>>(async () => completedTurn),
    });
    await fixture.projector.publish(
      eventDraft(
        "previous-terminal",
        {
          type: "thread.state.changed",
          thread: { ...summary(fixture.threadId, "completed"), runtimeId: "runtime-projected" },
        },
        fixture.threadId,
      ),
    );
    const received: StreamThreadRunEvent[] = [];

    const run = await runProjectedAppServerPrompt({
      afterSeq: 0,
      appServer: fixture.appServer as never,
      mapper: fixture.mapper,
      projector: fixture.projector,
      prompt: "Continue after replay",
      send: (event) => void received.push(event),
      threadId: fixture.threadId,
      workspacePath: "/tmp/projected-runs",
    });
    const result = await run.completion;

    expect(result.thread.state).toBe("completed");
    expect(received.map((event) => event.type)).toEqual([
      "thread.state.changed",
      "thread.message.created",
      "thread.state.changed",
      "thread.state.changed",
      "thread.message.completed",
      "thread.state.changed",
    ]);
    expect(received.at(-2)).toMatchObject({
      message: { content: "current", role: "assistant" },
    });
  });

  it("keeps polling and persists terminal output after the client detaches", async () => {
    const runningTurn: AppServerTurn = {
      id: "turn-polled",
      items: [],
      status: "running",
      error: null,
      startedAt: 100,
      completedAt: null,
    };
    const completedTurn: AppServerTurn = {
      ...runningTurn,
      items: [{ id: "assistant-polled", type: "agentMessage", text: "from poll" }],
      status: "completed",
      completedAt: 101,
    };
    const pollGate = deferred<void>();
    const fixture = await createFixture({
      readThread: vi.fn<
        (threadId: string, options?: { includeTurns?: boolean }) => Promise<AppServerThread>
      >(async (_threadId, options) => {
        if (options?.includeTurns) {
          await pollGate.promise;
          return appServerThread(fixtureThreadId, "completed", [completedTurn]);
        }
        return appServerThread(fixtureThreadId, "idle");
      }),
      startTurn: vi.fn<() => Promise<AppServerTurn>>(async () => runningTurn),
      threadId: fixtureThreadId,
    });
    const received: string[] = [];
    const interruptTurn = vi.fn<() => Promise<void>>(async () => undefined);
    Object.assign(fixture.appServer, { interruptTurn });

    const run = await runProjectedAppServerPrompt({
      appServer: fixture.appServer as never,
      mapper: fixture.mapper,
      pollIntervalMs: 1,
      projector: fixture.projector,
      prompt: "Poll this",
      send: (event) => void received.push(event.type),
      threadId: fixture.threadId,
      workspacePath: "/tmp/projected-runs",
    });
    run.detachClient();
    pollGate.resolve();
    const result = await run.completion;

    expect(result.thread.state).toBe("completed");
    expect(interruptTurn).not.toHaveBeenCalled();
    expect(received).not.toContain("thread.message.completed");
    const persisted = await fixture.store.listEventsAfter(0, { threadId: fixture.threadId });
    expect(persisted.map((event) => event.type)).toContain("thread.message.completed");
    expect(persisted.at(-1)?.payload).toMatchObject({
      type: "thread.state.changed",
      thread: { state: "completed" },
    });
  });

  it("persists a startTurn failure and delivers the final error before closing", async () => {
    const fixture = await createFixture({
      startTurn: vi.fn<() => Promise<AppServerTurn>>(async () => {
        throw new Error("daemon reset");
      }),
    });
    const received: string[] = [];

    const run = await runProjectedAppServerPrompt({
      appServer: fixture.appServer as never,
      mapper: fixture.mapper,
      projector: fixture.projector,
      prompt: "Fail durably",
      send: (event) => void received.push(event.type),
      threadId: fixture.threadId,
      workspacePath: "/tmp/projected-runs",
    });
    const result = await run.completion;

    expect(result.thread).toMatchObject({ lastError: "daemon reset", state: "failed" });
    expect(received.slice(-3)).toEqual([
      "thread.message.created",
      "thread.state.changed",
      "thread.error",
    ]);
    expect(run.clientAttachment?.isClosed()).toBe(true);
    const persisted = await fixture.store.listEventsAfter(0, { threadId: fixture.threadId });
    expect(persisted.at(-1)?.payload).toMatchObject({
      type: "thread.error",
      error: { code: "codex_run_failed", message: "daemon reset" },
    });
  });
});

const fixtureThreadId = "thread-projected";

async function createFixture(options: {
  readThread?: (threadId: string, options?: { includeTurns?: boolean }) => Promise<AppServerThread>;
  startTurn: () => Promise<AppServerTurn>;
  threadId?: string;
}) {
  const threadId = options.threadId ?? fixtureThreadId;
  const readThread =
    options.readThread ??
    vi.fn<CodexAppServerClient["readThread"]>(async () => appServerThread(threadId, "idle"));
  const startTurn = options.startTurn;
  const appServer = {
    readThread,
    rejectRequest: vi.fn<CodexAppServerClient["rejectRequest"]>(async () => undefined),
    startTurn,
  };
  const threads = new Map([[threadId, summary(threadId, "idle")]]);
  const state = createAppServerRuntimeEventProjectionState({
    appServer: appServer as never,
    runtimeId: "runtime-projected",
    threads,
  });
  const mapper = createAppServerRuntimeEventMapper(state);
  const store = await createRelayStateStore(":memory:");
  const projector = new RuntimeEventProjector({ store });
  return { appServer, mapper, projector, readThread, startTurn, state, store, threadId };
}

function appServerThread(
  threadId: string,
  status: string,
  turns?: AppServerTurn[],
): AppServerThread {
  return {
    id: threadId,
    preview: threadId,
    createdAt: 100,
    updatedAt: 101,
    status,
    cwd: "/tmp/projected-runs",
    source: "app",
    modelProvider: "proxy",
    name: threadId,
    turns,
  };
}

function summary(threadId: string, state: "completed" | "idle" | "running") {
  return ThreadSummarySchema.parse({
    id: threadId,
    title: threadId,
    createdAt: "2026-07-22T00:00:00.000Z",
    updatedAt: "2026-07-22T00:00:00.000Z",
    state,
    messageCount: 0,
  });
}

function eventDraft(
  eventId: string,
  event: StreamThreadRunEvent,
  threadId = "thread-attach",
): RuntimeEventDraft {
  return {
    eventId,
    payload: JSON.parse(JSON.stringify(event)),
    runtimeId: "runtime-projected",
    threadId,
    type: event.type,
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}
