import { setTimeout as delay } from "node:timers/promises";

import { describe, expect, it, vi } from "vitest";

import { AppServerThreadSubscriptionManager } from "../src/app-server-thread-subscriptions.js";

describe("AppServerThreadSubscriptionManager", () => {
  it("resumes without configuration overrides and retires the subscription after release", async () => {
    const resumeThread = vi.fn<
      (params: { excludeTurns?: boolean; threadId: string }) => Promise<ReturnType<typeof thread>>
    >(async () => thread("thread-shared", "idle"));
    const unsubscribeThread = vi.fn<(threadId: string) => Promise<void>>(async () => undefined);
    const manager = new AppServerThreadSubscriptionManager({
      appServer: {
        isConnected: () => true,
        resumeThread,
        unsubscribeThread,
      },
      retentionMs: 5,
    });

    const lease = await manager.acquire("thread-shared");
    expect(resumeThread).toHaveBeenCalledWith({
      excludeTurns: true,
      threadId: "thread-shared",
    });
    lease.release();
    await delay(20);

    expect(unsubscribeThread).toHaveBeenCalledWith("thread-shared");
    manager.dispose();
  });

  it("bridges detail prewarm to stream acquire without resuming twice", async () => {
    const resumeThread = vi.fn<
      (params: { excludeTurns?: boolean; threadId: string }) => Promise<ReturnType<typeof thread>>
    >(async () => thread("thread-shared"));
    const unsubscribeThread = vi.fn<(threadId: string) => Promise<void>>(async () => undefined);
    const manager = new AppServerThreadSubscriptionManager({
      appServer: {
        isConnected: () => true,
        resumeThread,
        unsubscribeThread,
      },
      retentionMs: 20,
    });

    await manager.prewarm("thread-shared");
    const lease = await manager.acquire("thread-shared");
    await delay(30);

    expect(resumeThread).toHaveBeenCalledTimes(1);
    expect(unsubscribeThread).not.toHaveBeenCalled();
    lease.release();
    manager.dispose();
  });

  it("rejoins retained threads after the shared app-server reconnects", async () => {
    const connectionHandlers = new Set<(connected: boolean) => void>();
    const resumeThread = vi.fn<
      (params: { excludeTurns?: boolean; threadId: string }) => Promise<ReturnType<typeof thread>>
    >(async () => thread("thread-shared"));
    const manager = new AppServerThreadSubscriptionManager({
      appServer: {
        onConnectionStateChange(handler) {
          connectionHandlers.add(handler);
          return () => connectionHandlers.delete(handler);
        },
        resumeThread,
      },
      retentionMs: 1_000,
    });
    const lease = await manager.acquire("thread-shared");

    for (const handler of connectionHandlers) {
      handler(false);
      handler(true);
    }
    await vi.waitFor(() => expect(resumeThread).toHaveBeenCalledTimes(2));

    lease.release();
    manager.dispose();
  });

  it("retires a released thread that completed while the app-server connection was down", async () => {
    const connectionHandlers = new Set<(connected: boolean) => void>();
    const resumeThread = vi
      .fn<
        (params: { excludeTurns?: boolean; threadId: string }) => Promise<ReturnType<typeof thread>>
      >()
      .mockResolvedValueOnce(thread("thread-shared"))
      .mockResolvedValueOnce(thread("thread-shared", "idle"));
    const unsubscribeThread = vi.fn<(threadId: string) => Promise<void>>(async () => undefined);
    const manager = new AppServerThreadSubscriptionManager({
      appServer: {
        isConnected: () => true,
        onConnectionStateChange(handler) {
          connectionHandlers.add(handler);
          return () => connectionHandlers.delete(handler);
        },
        resumeThread,
        unsubscribeThread,
      },
      retentionMs: 5,
    });
    const lease = await manager.acquire("thread-shared");
    lease.release();

    for (const handler of connectionHandlers) {
      handler(false);
      handler(true);
    }
    await vi.waitFor(() => expect(resumeThread).toHaveBeenCalledTimes(2));
    await delay(20);

    expect(unsubscribeThread).toHaveBeenCalledWith("thread-shared");
    manager.dispose();
  });

  it("retains an active thread after the last viewer leaves and retires it at terminal", async () => {
    const notificationHandlers = new Set<
      (notification: { method: string; params: unknown }) => void
    >();
    const resumeThread = vi.fn<
      (params: { excludeTurns?: boolean; threadId: string }) => Promise<ReturnType<typeof thread>>
    >(async () => thread("thread-active"));
    const unsubscribeThread = vi.fn<(threadId: string) => Promise<void>>(async () => undefined);
    const manager = new AppServerThreadSubscriptionManager({
      appServer: {
        isConnected: () => true,
        onNotification(handler) {
          notificationHandlers.add(handler);
          return () => notificationHandlers.delete(handler);
        },
        resumeThread,
        unsubscribeThread,
      },
      retentionMs: 5,
    });

    const lease = await manager.acquire("thread-active");
    lease.release();
    await delay(20);
    expect(unsubscribeThread).not.toHaveBeenCalled();

    for (const handler of notificationHandlers) {
      handler({ method: "turn/completed", params: { threadId: "thread-active" } });
    }
    await delay(20);
    expect(unsubscribeThread).toHaveBeenCalledWith("thread-active");
    manager.dispose();
  });

  it("does not let a pending resume response overwrite newer thread activity", async () => {
    const notificationHandlers = new Set<
      (notification: { method: string; params: unknown }) => void
    >();
    const resumed = deferred<ReturnType<typeof thread>>();
    const resumeThread = vi.fn<
      (params: { excludeTurns?: boolean; threadId: string }) => Promise<ReturnType<typeof thread>>
    >(() => resumed.promise);
    const unsubscribeThread = vi.fn<(threadId: string) => Promise<void>>(async () => undefined);
    const manager = new AppServerThreadSubscriptionManager({
      appServer: {
        isConnected: () => true,
        onNotification(handler) {
          notificationHandlers.add(handler);
          return () => notificationHandlers.delete(handler);
        },
        resumeThread,
        unsubscribeThread,
      },
      retentionMs: 5,
    });

    const acquiring = manager.acquire("thread-racing-resume");
    for (const handler of notificationHandlers) {
      handler({ method: "turn/started", params: { threadId: "thread-racing-resume" } });
    }
    resumed.resolve(thread("thread-racing-resume", "idle"));
    const lease = await acquiring;
    lease.release();
    await delay(20);

    expect(unsubscribeThread).not.toHaveBeenCalled();
    manager.dispose();
  });

  it("rejoins when a new turn starts while unsubscribe is in flight", async () => {
    const notificationHandlers = new Set<
      (notification: { method: string; params: unknown }) => void
    >();
    const closing = deferred<void>();
    const resumeThread = vi.fn<
      (params: { excludeTurns?: boolean; threadId: string }) => Promise<ReturnType<typeof thread>>
    >(async () => thread("thread-racing-unsubscribe", "idle"));
    const unsubscribeThread = vi.fn<(threadId: string) => Promise<void>>(() => closing.promise);
    const manager = new AppServerThreadSubscriptionManager({
      appServer: {
        isConnected: () => true,
        onNotification(handler) {
          notificationHandlers.add(handler);
          return () => notificationHandlers.delete(handler);
        },
        resumeThread,
        unsubscribeThread,
      },
      retentionMs: 5,
    });

    const lease = await manager.acquire("thread-racing-unsubscribe");
    lease.release();
    await vi.waitFor(() => expect(unsubscribeThread).toHaveBeenCalledOnce());
    for (const handler of notificationHandlers) {
      handler({ method: "turn/started", params: { threadId: "thread-racing-unsubscribe" } });
    }
    closing.resolve();
    await vi.waitFor(() => expect(resumeThread).toHaveBeenCalledTimes(2));

    manager.dispose();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function thread(threadId: string, status: "active" | "idle" = "active") {
  const now = Date.now() / 1_000;
  return {
    createdAt: now,
    cwd: "/tmp",
    id: threadId,
    modelProvider: "proxy",
    name: null,
    preview: "",
    source: "app",
    status: { type: status },
    updatedAt: now,
  };
}
