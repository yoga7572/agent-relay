import { describe, expect, it, vi } from "vitest";

import type { AppServerNotification, AppServerRequest } from "../src/app-server.js";
import type {
  JsonValue,
  RuntimeEvent,
  RuntimeEventInput,
  RuntimeEventListOptions,
  RuntimeEventReplayWindow,
} from "../src/relay-state-store.js";
import {
  RuntimeEventProjector,
  RuntimeEventReplayGapError,
  type AppServerRuntimeEventSource,
  type RuntimeEventProjectorStore,
} from "../src/runtime-event-projector.js";

describe("RuntimeEventProjector", () => {
  it("owns one app-server subscription and persists before fan-out", async () => {
    const appServer = new FakeAppServerEventSource();
    const store = new MemoryRuntimeEventStore();
    const timeline: string[] = [];
    store.onAppend = (event) => timeline.push(`append:${event.type}`);
    const projector = new RuntimeEventProjector({
      appServer,
      projectNotification(notification) {
        return draft(notification.method, threadIdFromParams(notification.params));
      },
      projectRequest(request) {
        return draft(request.method, threadIdFromParams(request.params));
      },
      store,
    });

    projector.start();
    projector.start();
    const received: RuntimeEvent[] = [];
    await projector.subscribe({
      afterSeq: 0,
      onEvent(event) {
        timeline.push(`deliver:${event.type}`);
        received.push(event);
      },
      threadId: "thread-1",
    });

    appServer.emitNotification({
      method: "item/agentMessage/delta",
      params: { threadId: "thread-1" },
    });
    appServer.emitRequest({
      id: 7,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thread-1" },
    });
    await projector.flush();

    expect(appServer.notificationRegistrations).toBe(1);
    expect(appServer.requestRegistrations).toBe(1);
    expect(received.map((event) => event.type)).toEqual([
      "item/agentMessage/delta",
      "item/commandExecution/requestApproval",
    ]);
    expect(received.every((event) => event.eventId.length > 0)).toBe(true);
    expect(timeline).toEqual([
      "append:item/agentMessage/delta",
      "deliver:item/agentMessage/delta",
      "append:item/commandExecution/requestApproval",
      "deliver:item/commandExecution/requestApproval",
    ]);

    projector.dispose();
    expect(appServer.notificationHandlers.size).toBe(0);
    expect(appServer.requestHandlers.size).toBe(0);
  });

  it("does not claim app-server requests without a request projector", () => {
    const appServer = new FakeAppServerEventSource();
    const projector = new RuntimeEventProjector({
      appServer,
      projectNotification: () => undefined,
      store: new MemoryRuntimeEventStore(),
    });

    expect(appServer.notificationRegistrations).toBe(1);
    expect(appServer.requestRegistrations).toBe(0);
    projector.dispose();
  });

  it("fans out only after append succeeds and only to the matching thread", async () => {
    const store = new MemoryRuntimeEventStore();
    const appendGate = deferred<void>();
    store.appendGate = appendGate.promise;
    const projector = new RuntimeEventProjector({ store });
    const threadOneEvents: RuntimeEvent[] = [];
    const threadTwoEvents: RuntimeEvent[] = [];
    await projector.subscribe({
      onEvent: (event) => void threadOneEvents.push(event),
      threadId: "thread-1",
    });
    await projector.subscribe({
      onEvent: (event) => void threadTwoEvents.push(event),
      threadId: "thread-2",
    });

    const publishing = projector.publish(draft("thread.message.created", "thread-1"));
    await store.appendStarted.promise;
    expect(threadOneEvents).toEqual([]);
    expect(threadTwoEvents).toEqual([]);

    appendGate.resolve();
    const persisted = await publishing;
    await projector.flush();
    expect(threadOneEvents).toEqual([persisted]);
    expect(threadTwoEvents).toEqual([]);
  });

  it("replays through an atomic barrier, then drains buffered live events in order", async () => {
    const store = new MemoryRuntimeEventStore();
    await store.appendEvent({ ...draft("event-1", "thread-1"), eventId: "event-1" });
    await store.appendEvent({ ...draft("event-2", "thread-1"), eventId: "event-2" });
    store.listGate = deferred<void>();
    const projector = new RuntimeEventProjector({ store });
    const received: number[] = [];

    const subscribing = projector.subscribe({
      afterSeq: 0,
      async onEvent(event) {
        await Promise.resolve();
        received.push(event.seq);
      },
      threadId: "thread-1",
    });
    await store.listStarted.promise;

    const liveEvent = await projector.publish({
      ...draft("event-3", "thread-1"),
      eventId: "event-3",
    });
    expect(liveEvent.seq).toBe(3);
    expect(received).toEqual([]);

    store.listGate.resolve();
    const subscription = await subscribing;
    expect(subscription.barrierSeq).toBe(2);
    expect(received).toEqual([1, 2, 3]);

    await projector.publish({ ...draft("event-4", "thread-1"), eventId: "event-4" });
    await projector.flush();
    expect(received).toEqual([1, 2, 3, 4]);

    subscription.close();
    await projector.publish({ ...draft("event-5", "thread-1"), eventId: "event-5" });
    await projector.flush();
    expect(received).toEqual([1, 2, 3, 4]);
  });

  it("rejects a cursor behind the retained replay window instead of silently skipping events", async () => {
    const store = new MemoryRuntimeEventStore();
    for (let index = 1; index <= 4; index += 1) {
      await store.appendEvent({
        ...draft(`event-${index}`, "thread-1"),
        eventId: `event-${index}`,
      });
    }
    store.pruneThrough(2);
    const projector = new RuntimeEventProjector({ store });
    const onEvent = vi.fn<(event: RuntimeEvent) => void>();

    await expect(
      projector.subscribe({ afterSeq: 0, onEvent, threadId: "thread-1" }),
    ).rejects.toEqual(
      expect.objectContaining<Partial<RuntimeEventReplayGapError>>({
        afterSeq: 0,
        code: "event_replay_gap",
        earliestSeq: 3,
        latestSeq: 4,
      }),
    );
    expect(onEvent).not.toHaveBeenCalled();

    const retained: number[] = [];
    await projector.subscribe({
      afterSeq: 2,
      onEvent: (event) => void retained.push(event.seq),
      threadId: "thread-1",
    });
    expect(retained).toEqual([3, 4]);
  });

  it("does not fan out an idempotently re-appended event", async () => {
    const store = new MemoryRuntimeEventStore();
    const projector = new RuntimeEventProjector({ store });
    await projector.publish({ ...draft("event", "thread-1"), eventId: "stable-event-id" });
    const received: RuntimeEvent[] = [];
    await projector.subscribe({
      onEvent: (event) => void received.push(event),
      threadId: "thread-1",
    });

    const duplicate = await projector.publish({
      ...draft("event", "thread-1"),
      eventId: "stable-event-id",
    });
    await projector.flush();

    expect(duplicate.seq).toBe(1);
    expect(received).toEqual([]);
  });

  it("reports projection failures without publishing an event", async () => {
    const appServer = new FakeAppServerEventSource();
    const store = new MemoryRuntimeEventStore();
    store.appendError = new Error("database unavailable");
    const onError = vi.fn<(error: unknown) => void>();
    const projector = new RuntimeEventProjector({
      appServer,
      onError,
      projectNotification: (notification) =>
        draft(notification.method, threadIdFromParams(notification.params)),
      store,
    });
    const onEvent = vi.fn<(event: RuntimeEvent) => void>();
    await projector.subscribe({ afterSeq: 0, onEvent, threadId: "thread-1" });

    appServer.emitNotification({ method: "turn/started", params: { threadId: "thread-1" } });
    await projector.flush();

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "database unavailable" }),
    );
    expect(onEvent).not.toHaveBeenCalled();
  });

  it("invalidates failed mapper state and reseeds before the next notification", async () => {
    const appServer = new FakeAppServerEventSource();
    const store = new MemoryRuntimeEventStore();
    store.appendError = new Error("database unavailable");
    const reseedGate = deferred<void>();
    const invalidated = deferred<void>();
    const projectedDeltas: string[] = [];
    let mappedContent = "seed:";
    const subscriberError = vi.fn<(error: unknown) => void>();
    const projector = new RuntimeEventProjector({
      appServer,
      invalidateProjection(threadId) {
        expect(threadId).toBe("thread-1");
        mappedContent = "invalid:";
        store.appendError = undefined;
        invalidated.resolve();
      },
      projectNotification(notification) {
        const delta = String((notification.params as { delta?: unknown }).delta ?? "");
        projectedDeltas.push(delta);
        mappedContent += delta;
        return {
          ...draft("thread.message.delta", "thread-1"),
          eventId: `delta:${delta}`,
          payload: { content: mappedContent, type: "thread.message.delta" },
        };
      },
      async reseedProjection(threadId) {
        expect(threadId).toBe("thread-1");
        await reseedGate.promise;
        mappedContent = "snapshot:";
      },
      store,
    });
    await projector.subscribe({
      afterSeq: 0,
      onError: subscriberError,
      onEvent: () => undefined,
      threadId: "thread-1",
    });
    await projector.subscribe({
      afterSeq: 0,
      onError() {
        throw new Error("transport callback failed");
      },
      onEvent: () => undefined,
      threadId: "thread-1",
    });

    appServer.emitNotification({
      method: "item/agentMessage/delta",
      params: { delta: "lost", threadId: "thread-1" },
    });
    await invalidated.promise;
    appServer.emitNotification({
      method: "item/agentMessage/delta",
      params: { delta: "next", threadId: "thread-1" },
    });
    await Promise.resolve();

    expect(projectedDeltas).toEqual(["lost"]);
    expect(subscriberError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "database unavailable" }),
    );
    reseedGate.resolve();
    await projector.flush();

    expect(projectedDeltas).toEqual(["lost", "next"]);
    expect(store.events).toHaveLength(1);
    expect(store.events[0]?.payload).toEqual({
      content: "snapshot:next",
      type: "thread.message.delta",
    });
  });

  it("invalidates a replay-list race and reseeds before a replacement subscription", async () => {
    const appServer = new FakeAppServerEventSource();
    const store = new MemoryRuntimeEventStore();
    store.listGate = deferred<void>();
    store.listError = new Error("replay read failed");
    const invalidateProjection = vi.fn<(threadId: string) => void>();
    const reseedProjection = vi.fn<(threadId: string) => void>();
    const projector = new RuntimeEventProjector({
      appServer,
      invalidateProjection,
      projectNotification: (notification) => ({
        ...draft(notification.method, "thread-1"),
        eventId: "live-during-replay",
      }),
      reseedProjection,
      store,
    });

    const firstSubscription = projector.subscribe({
      afterSeq: 0,
      onEvent: () => undefined,
      threadId: "thread-1",
    });
    await store.listStarted.promise;
    appServer.emitNotification({ method: "turn/started", params: { threadId: "thread-1" } });
    store.listGate.resolve();

    await expect(firstSubscription).rejects.toThrow("replay read failed");
    await projector.flush();
    expect(store.events.map((event) => event.eventId)).toEqual(["live-during-replay"]);
    expect(invalidateProjection).toHaveBeenCalledWith(
      "thread-1",
      expect.objectContaining({ message: "replay read failed" }),
    );

    const replayed: string[] = [];
    await projector.subscribe({
      afterSeq: 0,
      onEvent: (event) => void replayed.push(event.eventId),
      threadId: "thread-1",
    });
    expect(reseedProjection).toHaveBeenCalledWith("thread-1");
    expect(replayed).toEqual(["live-during-replay"]);
  });
});

class FakeAppServerEventSource implements AppServerRuntimeEventSource {
  readonly notificationHandlers = new Set<(notification: AppServerNotification) => void>();
  notificationRegistrations = 0;
  readonly requestHandlers = new Set<(request: AppServerRequest) => void>();
  requestRegistrations = 0;

  onNotification(handler: (notification: AppServerNotification) => void) {
    this.notificationRegistrations += 1;
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  onRequest(handler: (request: AppServerRequest) => void) {
    this.requestRegistrations += 1;
    this.requestHandlers.add(handler);
    return () => this.requestHandlers.delete(handler);
  }

  emitNotification(notification: AppServerNotification) {
    for (const handler of this.notificationHandlers) {
      handler(notification);
    }
  }

  emitRequest(request: AppServerRequest) {
    for (const handler of this.requestHandlers) {
      handler(request);
    }
  }
}

class MemoryRuntimeEventStore implements RuntimeEventProjectorStore {
  appendError?: Error;
  appendGate?: Promise<void>;
  readonly appendStarted = deferred<void>();
  readonly events: RuntimeEvent[] = [];
  latestSequence = 0;
  listError?: Error;
  listGate?: ReturnType<typeof deferred<void>>;
  readonly listStarted = deferred<void>();
  onAppend?: (event: RuntimeEvent) => void;

  async appendEvent(input: RuntimeEventInput) {
    this.appendStarted.resolve();
    await this.appendGate;
    if (this.appendError) {
      throw this.appendError;
    }
    const existing = this.events.find((event) => event.eventId === input.eventId);
    if (existing) {
      return existing;
    }
    const createdAt = input.createdAt ?? Date.now();
    const event: RuntimeEvent = {
      ...input,
      createdAt,
      occurredAt: input.occurredAt ?? createdAt,
      seq: ++this.latestSequence,
    };
    this.events.push(event);
    this.onAppend?.(event);
    return event;
  }

  async latestSeq() {
    return this.latestSequence;
  }

  async eventReplayWindow(): Promise<RuntimeEventReplayWindow> {
    return {
      ...(this.events[0] ? { earliestSeq: this.events[0].seq } : {}),
      latestSeq: this.latestSequence,
    };
  }

  async listEventsAfter(afterSeq: number, options: RuntimeEventListOptions = {}) {
    this.listStarted.resolve();
    await this.listGate?.promise;
    if (this.listError) {
      const error = this.listError;
      this.listError = undefined;
      throw error;
    }
    return this.events.filter(
      (event) =>
        event.seq > afterSeq &&
        (options.throughSeq === undefined || event.seq <= options.throughSeq) &&
        (options.threadId === undefined || event.threadId === options.threadId) &&
        (options.runtimeId === undefined || event.runtimeId === options.runtimeId),
    );
  }

  pruneThrough(seq: number) {
    const firstRetainedIndex = this.events.findIndex((event) => event.seq > seq);
    this.events.splice(0, firstRetainedIndex === -1 ? this.events.length : firstRetainedIndex);
  }
}

function draft(type: string, threadId: string) {
  return {
    payload: { type } satisfies JsonValue,
    runtimeId: "runtime-1",
    threadId,
    type,
  };
}

function threadIdFromParams(params: unknown) {
  if (params && typeof params === "object" && "threadId" in params) {
    const threadId = (params as { threadId?: unknown }).threadId;
    if (typeof threadId === "string") {
      return threadId;
    }
  }
  throw new Error("missing threadId");
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}
