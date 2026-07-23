import { randomUUID } from "node:crypto";

import type { AppServerNotification, AppServerRequest } from "./app-server.js";
import type {
  RelayStateStore,
  RuntimeEvent,
  RuntimeEventInput,
  RuntimeEventReplayWindow,
} from "./relay-state-store.js";

export type CanonicalRuntimeEvent = RuntimeEvent;

export type RuntimeEventDraft = Omit<RuntimeEventInput, "eventId"> & {
  eventId?: string;
};

export type RuntimeEventProjectorStore = Pick<
  RelayStateStore,
  "appendEvent" | "eventReplayWindow" | "latestSeq" | "listEventsAfter"
>;

export class RuntimeEventReplayGapError extends Error {
  readonly afterSeq: number;
  readonly code = "event_replay_gap";
  readonly earliestSeq?: number;
  readonly latestSeq: number;

  constructor(afterSeq: number, window: RuntimeEventReplayWindow) {
    const available =
      window.earliestSeq === undefined
        ? `no retained events before high-water ${window.latestSeq}`
        : `retained events start at ${window.earliestSeq}`;
    super(`Event replay cursor ${afterSeq} is outside the available window; ${available}.`);
    this.name = "RuntimeEventReplayGapError";
    this.afterSeq = afterSeq;
    this.earliestSeq = window.earliestSeq;
    this.latestSeq = window.latestSeq;
  }
}

export function isRuntimeEventReplayGapError(error: unknown): error is RuntimeEventReplayGapError {
  return error instanceof RuntimeEventReplayGapError;
}

export type AppServerRuntimeEventSource = {
  onNotification(handler: (notification: AppServerNotification) => void): () => void;
  onRequest(handler: (request: AppServerRequest) => void): () => void;
};

type MaybePromise<T> = T | Promise<T>;
type ProjectedRuntimeEvents = RuntimeEventDraft | readonly RuntimeEventDraft[] | null | undefined;

export type RuntimeEventProjectorOptions = {
  appServer?: AppServerRuntimeEventSource;
  invalidateProjection?: (threadId: string, error: unknown) => MaybePromise<void>;
  onError?: (error: unknown) => void;
  projectNotification?: (
    notification: AppServerNotification,
  ) => MaybePromise<ProjectedRuntimeEvents>;
  projectRequest?: (request: AppServerRequest) => MaybePromise<ProjectedRuntimeEvents>;
  reseedProjection?: (threadId: string) => MaybePromise<void>;
  store: RuntimeEventProjectorStore;
};

export type RuntimeEventSubscription = {
  barrierSeq: number;
  close(): void;
};

export type SubscribeRuntimeEventsOptions = {
  afterSeq?: number;
  onError?: (error: unknown) => void;
  onEvent: (event: CanonicalRuntimeEvent) => MaybePromise<void>;
  runtimeId?: string;
  threadId: string;
};

type Subscriber = {
  buffer: CanonicalRuntimeEvent[];
  closed: boolean;
  deliveryTail: Promise<void>;
  onError?: (error: unknown) => void;
  onEvent: (event: CanonicalRuntimeEvent) => MaybePromise<void>;
  phase: "live" | "replaying";
  runtimeId?: string;
  threadId: string;
};

/**
 * Owns the single raw app-server event subscription and projects it into a
 * durable, ordered event stream. Transport concerns such as SSE and E2EE stay
 * outside this module.
 */
export class RuntimeEventProjector {
  private disposed = false;
  private readonly invalidThreadIds = new Set<string>();
  private notificationCleanup?: () => void;
  private operationTail: Promise<void> = Promise.resolve();
  private readonly options: RuntimeEventProjectorOptions;
  private requestCleanup?: () => void;
  private started = false;
  private readonly subscribersByThreadId = new Map<string, Set<Subscriber>>();

  constructor(options: RuntimeEventProjectorOptions) {
    this.options = options;
    this.start();
  }

  /** Idempotent so composition code cannot accidentally double-subscribe. */
  start() {
    if (this.started) {
      return;
    }
    if (this.disposed) {
      throw new Error("Runtime event projector is disposed.");
    }
    this.started = true;

    if (!this.options.appServer) {
      return;
    }

    if (this.options.projectNotification) {
      this.notificationCleanup = this.options.appServer.onNotification((notification) => {
        this.enqueueProjection(projectionThreadId(notification.params), () =>
          this.options.projectNotification?.(notification),
        );
      });
    }
    if (this.options.projectRequest) {
      this.requestCleanup = this.options.appServer.onRequest((request) => {
        this.enqueueProjection(projectionThreadId(request.params), () =>
          this.options.projectRequest?.(request),
        );
      });
    }
  }

  async publish(draft: RuntimeEventDraft): Promise<CanonicalRuntimeEvent> {
    this.assertActive();
    return this.enqueueOperation(async () => {
      try {
        return await this.persistAndFanOut(draft);
      } catch (error) {
        await this.invalidateProjection(draft.threadId, error);
        throw error;
      }
    });
  }

  /**
   * Registers the subscriber before taking its replay barrier. New events are
   * buffered until replay through that barrier is queued for delivery.
   */
  async subscribe(options: SubscribeRuntimeEventsOptions): Promise<RuntimeEventSubscription> {
    this.assertActive();
    assertSequence(options.afterSeq, "afterSeq");
    if (!options.threadId.trim()) {
      throw new Error("threadId must not be empty.");
    }

    const subscriber: Subscriber = {
      buffer: [],
      closed: false,
      deliveryTail: Promise.resolve(),
      onError: options.onError,
      onEvent: options.onEvent,
      phase: "replaying",
      runtimeId: options.runtimeId,
      threadId: options.threadId,
    };

    let barrierSeq: number;
    try {
      barrierSeq = await this.enqueueOperation(async () => {
        await this.ensureProjectionReady(options.threadId);
        const replayWindow = await this.options.store.eventReplayWindow();
        const requestedAfterSeq = options.afterSeq;
        if (
          requestedAfterSeq !== undefined &&
          replayCursorHasGap(requestedAfterSeq, replayWindow)
        ) {
          throw new RuntimeEventReplayGapError(requestedAfterSeq, replayWindow);
        }
        this.addSubscriber(subscriber);
        return replayWindow.latestSeq;
      });
    } catch (error) {
      if (!isRuntimeEventReplayGapError(error)) {
        await this.enqueueOperation(() => this.invalidateProjection(options.threadId, error));
      }
      throw error;
    }
    const afterSeq = options.afterSeq ?? barrierSeq;

    let replay: CanonicalRuntimeEvent[];
    try {
      replay = await this.options.store.listEventsAfter(afterSeq, {
        runtimeId: options.runtimeId,
        threadId: options.threadId,
        throughSeq: barrierSeq,
      });
    } catch (error) {
      this.closeSubscriber(subscriber);
      await this.enqueueOperation(() => this.invalidateProjection(options.threadId, error));
      throw error;
    }

    try {
      const replayDeliveries = this.finishReplay(subscriber, replay, afterSeq, barrierSeq);
      await Promise.all(replayDeliveries);
    } catch (error) {
      this.closeSubscriber(subscriber);
      throw error;
    }

    return {
      barrierSeq,
      close: () => this.closeSubscriber(subscriber),
    };
  }

  async latestSeq() {
    return this.enqueueOperation(() => this.options.store.latestSeq());
  }

  /** Waits for persistence and currently queued subscriber callbacks. */
  async flush() {
    await this.operationTail;
    const deliveries = [...this.subscribersByThreadId.values()].flatMap((subscribers) =>
      [...subscribers].map((subscriber) => subscriber.deliveryTail),
    );
    await Promise.all(deliveries);
  }

  dispose() {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.notificationCleanup?.();
    this.requestCleanup?.();
    this.notificationCleanup = undefined;
    this.requestCleanup = undefined;
    for (const subscribers of this.subscribersByThreadId.values()) {
      for (const subscriber of subscribers) {
        subscriber.closed = true;
        subscriber.buffer.length = 0;
      }
    }
    this.subscribersByThreadId.clear();
  }

  private enqueueProjection(
    threadId: string | undefined,
    project: () => MaybePromise<ProjectedRuntimeEvents>,
  ) {
    if (this.disposed) {
      return;
    }
    void this.enqueueOperation(async () => {
      try {
        await this.ensureProjectionReady(threadId);
        const projected = await project();
        const drafts = projected ? (Array.isArray(projected) ? projected : [projected]) : [];
        for (const draft of drafts) {
          await this.persistAndFanOut(draft);
        }
      } catch (error) {
        await this.invalidateProjection(threadId, error);
        throw error;
      }
    }).catch((error: unknown) => this.options.onError?.(error));
  }

  private async ensureProjectionReady(threadId: string | undefined) {
    if (!threadId || !this.invalidThreadIds.has(threadId)) {
      return;
    }
    if (!this.options.reseedProjection) {
      throw new Error(`Runtime event projection for thread ${threadId} requires a reseed.`);
    }
    await this.options.reseedProjection(threadId);
    this.invalidThreadIds.delete(threadId);
  }

  private async invalidateProjection(threadId: string | undefined, error: unknown) {
    if (!threadId) {
      return;
    }
    this.invalidThreadIds.add(threadId);
    const subscribers = [...(this.subscribersByThreadId.get(threadId) ?? [])];
    for (const subscriber of subscribers) {
      this.closeSubscriber(subscriber);
      try {
        subscriber.onError?.(error);
      } catch (callbackError) {
        try {
          this.options.onError?.(callbackError);
        } catch {
          // A transport callback cannot be allowed to block mapper recovery.
        }
      }
    }
    await this.options.invalidateProjection?.(threadId, error);
  }

  private async persistAndFanOut(draft: RuntimeEventDraft) {
    const previousLatestSeq = await this.options.store.latestSeq();
    const event = await this.options.store.appendEvent({
      ...draft,
      eventId: draft.eventId ?? randomUUID(),
    });

    // appendEvent is idempotent by eventId. Do not fan out a pre-existing row
    // as though it were a new live event.
    if (event.seq <= previousLatestSeq) {
      return event;
    }

    const subscribers = this.subscribersByThreadId.get(event.threadId ?? "");
    if (!subscribers) {
      return event;
    }
    for (const subscriber of subscribers) {
      if (subscriber.closed || !matchesSubscriber(event, subscriber)) {
        continue;
      }
      if (subscriber.phase === "replaying") {
        subscriber.buffer.push(event);
      } else {
        this.queueDelivery(subscriber, event);
      }
    }
    return event;
  }

  private finishReplay(
    subscriber: Subscriber,
    storedEvents: readonly CanonicalRuntimeEvent[],
    afterSeq: number,
    barrierSeq: number,
  ) {
    if (subscriber.closed) {
      return [];
    }

    const seenEventIds = new Set<string>();
    const replay = [...storedEvents]
      .filter(
        (event) =>
          event.seq > afterSeq &&
          event.seq <= barrierSeq &&
          matchesSubscriber(event, subscriber) &&
          !seenEventIds.has(event.eventId),
      )
      .sort((left, right) => left.seq - right.seq)
      .filter((event) => {
        if (seenEventIds.has(event.eventId)) {
          return false;
        }
        seenEventIds.add(event.eventId);
        return true;
      });
    const buffered = subscriber.buffer
      .splice(0)
      .filter((event) => event.seq > barrierSeq && matchesSubscriber(event, subscriber))
      .sort((left, right) => left.seq - right.seq);

    // Queue all replay and buffered deliveries synchronously before live
    // fan-out can append to the same per-subscriber delivery chain.
    subscriber.phase = "live";
    return [...replay, ...buffered].map((event) => this.queueDelivery(subscriber, event));
  }

  private queueDelivery(subscriber: Subscriber, event: CanonicalRuntimeEvent) {
    const delivery = subscriber.deliveryTail.then(async () => {
      if (!subscriber.closed) {
        await subscriber.onEvent(event);
      }
    });
    subscriber.deliveryTail = delivery.catch((error: unknown) => {
      this.closeSubscriber(subscriber);
      subscriber.onError?.(error);
    });
    return delivery;
  }

  private addSubscriber(subscriber: Subscriber) {
    const subscribers =
      this.subscribersByThreadId.get(subscriber.threadId) ?? new Set<Subscriber>();
    subscribers.add(subscriber);
    this.subscribersByThreadId.set(subscriber.threadId, subscribers);
  }

  private closeSubscriber(subscriber: Subscriber) {
    if (subscriber.closed) {
      return;
    }
    subscriber.closed = true;
    subscriber.buffer.length = 0;
    const subscribers = this.subscribersByThreadId.get(subscriber.threadId);
    subscribers?.delete(subscriber);
    if (subscribers?.size === 0) {
      this.subscribersByThreadId.delete(subscriber.threadId);
    }
  }

  private enqueueOperation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationTail.then(operation, operation);
    this.operationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private assertActive() {
    if (this.disposed) {
      throw new Error("Runtime event projector is disposed.");
    }
  }
}

function matchesSubscriber(event: CanonicalRuntimeEvent, subscriber: Subscriber) {
  return (
    event.threadId === subscriber.threadId &&
    (subscriber.runtimeId === undefined || event.runtimeId === subscriber.runtimeId)
  );
}

function replayCursorHasGap(afterSeq: number, window: RuntimeEventReplayWindow) {
  if (afterSeq > window.latestSeq) {
    return true;
  }
  if (window.earliestSeq === undefined) {
    return afterSeq < window.latestSeq;
  }
  return afterSeq < window.earliestSeq - 1;
}

function assertSequence(value: number | undefined, name: string) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
    throw new Error(`${name} must be a non-negative safe integer.`);
  }
}

function projectionThreadId(params: unknown) {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return undefined;
  }
  const record = params as Record<string, unknown>;
  const threadId = record.threadId ?? record.conversationId;
  return typeof threadId === "string" && threadId.trim() ? threadId : undefined;
}
