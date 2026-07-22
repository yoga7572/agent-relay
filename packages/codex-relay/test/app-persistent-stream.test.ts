import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";
import { createRelayStateStore } from "../src/relay-state-store.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

describe("persistent app-server stream", () => {
  it("projects one raw notification stream to concurrent SSE clients and replays by seq", async () => {
    const workspacePath = await mkdtemp(join(tmpdir(), "agent-relay-projected-app-"));
    temporaryDirectories.push(workspacePath);
    const store = await createRelayStateStore(join(workspacePath, "relay-state.db"));
    const notificationHandlers = new Set<(notification: never) => void>();
    const requestHandlers = new Set<(request: never) => void>();
    const now = Date.now() / 1000;
    let scheduled = false;
    const appServer = {
      onNotification(handler: (notification: never) => void) {
        notificationHandlers.add(handler);
        return () => notificationHandlers.delete(handler);
      },
      onRequest(handler: (request: never) => void) {
        requestHandlers.add(handler);
        return () => requestHandlers.delete(handler);
      },
      readThread: vi.fn<() => Promise<unknown>>(async () => {
        if (!scheduled) {
          scheduled = true;
          setTimeout(() => {
            emit(notificationHandlers, {
              method: "turn/started",
              params: { threadId: "shared-thread", turnId: "turn-1" },
            });
            emit(notificationHandlers, {
              method: "item/agentMessage/delta",
              params: {
                delta: "one projected response",
                itemId: "assistant-1",
                threadId: "shared-thread",
                turnId: "turn-1",
              },
            });
            emit(notificationHandlers, {
              method: "turn/completed",
              params: {
                threadId: "shared-thread",
                turn: { id: "turn-1", items: [], status: "completed" },
                turnId: "turn-1",
              },
            });
          }, 20);
        }
        return {
          id: "shared-thread",
          createdAt: now,
          cwd: workspacePath,
          modelProvider: "proxy",
          name: "Shared thread",
          preview: "Shared thread",
          source: "app",
          status: { type: "active" },
          turns: [],
          updatedAt: now,
        };
      }),
    };
    const app = createApp({
      appServer: appServer as never,
      relayStateStore: store,
      runtimeId: "runtime-shared",
      syncRuntimeMode: "shared_live",
      workspacePath,
    });

    expect(notificationHandlers).toHaveLength(1);
    expect(requestHandlers).toHaveLength(1);
    const request = () =>
      app.request("/v1/threads/shared-thread/runs/stream", {
        body: JSON.stringify({ afterSeq: 0 }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
    const [left, right] = await Promise.all([request(), request()]);
    const [leftBody, rightBody] = await Promise.all([left.text(), right.text()]);

    expect(left.status).toBe(200);
    expect(right.status).toBe(200);
    expect(leftBody.match(/"type":"thread\.message\.delta"/g)).toHaveLength(1);
    expect(rightBody.match(/"type":"thread\.message\.delta"/g)).toHaveLength(1);
    expect(leftBody).toMatch(/id: \d+/);
    const deltas = (await store.listEventsAfter(0, { threadId: "shared-thread" })).filter(
      (event) => event.type === "thread.message.delta",
    );
    expect(deltas).toHaveLength(1);

    const detail = await app.request("/v1/threads/shared-thread");
    expect(await detail.json()).toMatchObject({
      runtimeId: "runtime-shared",
      snapshotSeq: expect.any(Number),
      thread: {
        liveSyncStatus: "live",
        runtimeId: "runtime-shared",
        runtimeOwner: "shared",
        syncRuntimeMode: "shared_live",
      },
    });
  });

  it("returns event_replay_gap when retention has removed the requested cursor range", async () => {
    const workspacePath = await mkdtemp(join(tmpdir(), "agent-relay-replay-gap-"));
    temporaryDirectories.push(workspacePath);
    const store = await createRelayStateStore(join(workspacePath, "relay-state.db"));
    for (let index = 1; index <= 3; index += 1) {
      await store.appendEvent({
        eventId: `expired-${index}`,
        payload: { type: "probe" },
        runtimeId: "runtime-shared",
        threadId: "shared-thread",
        type: "probe",
      });
    }
    await store.pruneEvents({ maxAgeMs: 60_000, maxEvents: 1 });
    const appServer = {
      onNotification: () => () => undefined,
      onRequest: () => () => undefined,
      readThread: vi.fn<() => Promise<unknown>>(async () => ({
        id: "shared-thread",
        createdAt: Date.now() / 1000,
        cwd: workspacePath,
        modelProvider: "proxy",
        name: "Shared thread",
        preview: "Shared thread",
        source: "app",
        status: { type: "idle" },
        turns: [],
        updatedAt: Date.now() / 1000,
      })),
    };
    const app = createApp({
      appServer: appServer as never,
      relayStateStore: store,
      runtimeId: "runtime-shared",
      syncRuntimeMode: "shared_live",
      workspacePath,
    });

    const response = await app.request("/v1/threads/shared-thread/runs/stream", {
      body: JSON.stringify({ afterSeq: 0 }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain('"code":"event_replay_gap"');
    expect(body).toContain("retained events start at 3");
  });
});

function emit(handlers: Set<(value: never) => void>, value: unknown) {
  for (const handler of handlers) {
    handler(value as never);
  }
}
