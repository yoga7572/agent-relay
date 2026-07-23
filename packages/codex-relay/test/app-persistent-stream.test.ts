import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";
import { createTursoPairingSessionStore } from "../src/pairing-store.js";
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
      readThread: vi.fn<() => Promise<unknown>>(async () => ({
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
      })),
      resumeThread: vi.fn<
        (params: { excludeTurns?: boolean; threadId: string }) => Promise<unknown>
      >(async (params) => {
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
          id: params.threadId,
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

    expect(notificationHandlers).toHaveLength(2);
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
    expect(left.headers.get("cache-control")).toBe("no-cache, no-transform");
    expect(left.headers.get("x-accel-buffering")).toBe("no");
    expect(appServer.resumeThread).toHaveBeenCalledTimes(1);
    expect(appServer.resumeThread).toHaveBeenCalledWith({
      excludeTurns: true,
      threadId: "shared-thread",
    });
    expect(leftBody.match(/"type":"thread\.message\.delta"/g)).toHaveLength(1);
    expect(rightBody.match(/"type":"thread\.message\.delta"/g)).toHaveLength(1);
    expect(leftBody).not.toContain("thread.sync.attached");
    expect(rightBody).not.toContain("thread.sync.attached");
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

  it("attaches at a fresh barrier before snapshot and streams only later events", async () => {
    const workspacePath = await mkdtemp(join(tmpdir(), "agent-relay-snapshot-stream-"));
    temporaryDirectories.push(workspacePath);
    const store = await createRelayStateStore(join(workspacePath, "relay-state.db"));
    const notificationHandlers = new Set<(notification: never) => void>();
    const requestHandlers = new Set<(request: never) => void>();
    const now = Date.now() / 1_000;
    const appServerThread = {
      id: "snapshot-thread",
      createdAt: now,
      cwd: workspacePath,
      modelProvider: "proxy",
      name: "Snapshot thread",
      preview: "Snapshot thread",
      source: "app",
      status: { type: "active" },
      turns: [],
      updatedAt: now,
    };
    const appServer = {
      onNotification(handler: (notification: never) => void) {
        notificationHandlers.add(handler);
        return () => notificationHandlers.delete(handler);
      },
      onRequest(handler: (request: never) => void) {
        requestHandlers.add(handler);
        return () => requestHandlers.delete(handler);
      },
      readThread: vi.fn<() => Promise<unknown>>(async () => appServerThread),
      resumeThread: vi.fn<() => Promise<unknown>>(async () => appServerThread),
    };
    const app = createApp({
      appServer: appServer as never,
      relayStateStore: store,
      syncRuntimeMode: "shared_live",
      workspacePath,
    });

    expect(await (await app.request("/version")).json()).toMatchObject({
      capabilities: { streamSnapshotV1: true },
    });

    emit(notificationHandlers, {
      method: "turn/started",
      params: { threadId: "snapshot-thread", turnId: "turn-snapshot" },
    });
    emit(notificationHandlers, {
      method: "item/agentMessage/delta",
      params: {
        delta: "before",
        itemId: "assistant-snapshot",
        threadId: "snapshot-thread",
        turnId: "turn-snapshot",
      },
    });
    await waitForStoredEvent(store, "thread.message.delta");
    const latestBeforeAttach = await store.latestSeq();
    const replayGate = gateNextReplay(store);

    const response = await app.request("/v1/threads/snapshot-thread/runs/stream", {
      body: JSON.stringify({ syncProtocol: 1 }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    await replayGate.started.promise;

    emit(notificationHandlers, {
      method: "item/agentMessage/delta",
      params: {
        delta: " staged",
        itemId: "assistant-snapshot",
        threadId: "snapshot-thread",
        turnId: "turn-snapshot",
      },
    });
    await waitForLatestSeq(store, latestBeforeAttach + 1);
    replayGate.release.resolve();

    const attachedPrefix = await readUntil(reader, '"type":"thread.sync.attached"');
    const attachedPayload = JSON.parse(
      attachedPrefix
        .split(/\r?\n/)
        .find((line) => line.startsWith("data:"))!
        .slice("data:".length)
        .trim(),
    ) as { barrierSeq: number; runtimeId: string };

    const detail = await app.request(
      `/v1/threads/snapshot-thread?syncProtocol=1&barrierSeq=${attachedPayload.barrierSeq}&runtimeId=${encodeURIComponent(attachedPayload.runtimeId)}`,
    );
    const detailBody = (await detail.json()) as {
      messages: Array<{ content: string }>;
      runtimeId: string;
      snapshotSeq: number;
    };
    expect(detailBody.runtimeId).toBe(attachedPayload.runtimeId);
    expect(detailBody.snapshotSeq).toBe(attachedPayload.barrierSeq);
    expect(detailBody.messages).toEqual(
      expect.arrayContaining([expect.objectContaining({ content: "before staged" })]),
    );

    emit(notificationHandlers, {
      method: "item/agentMessage/delta",
      params: {
        delta: " live",
        itemId: "assistant-snapshot",
        threadId: "snapshot-thread",
        turnId: "turn-snapshot",
      },
    });
    emit(notificationHandlers, {
      method: "turn/completed",
      params: {
        threadId: "snapshot-thread",
        turn: { id: "turn-snapshot", items: [], status: "completed" },
        turnId: "turn-snapshot",
      },
    });
    const body = `${attachedPrefix}${await readRemaining(reader)}`;

    expect(body).not.toContain('"delta":"before"');
    expect(body).toContain('"delta":" staged"');
    expect(body).toContain('"delta":" live"');
    expect(body).toContain('"offset":13');
    const attachedIndex = body.indexOf("thread.sync.attached");
    const stagedIndex = body.indexOf('"delta":" staged"');
    const liveIndex = body.indexOf('"delta":" live"');
    expect(attachedIndex).toBeGreaterThanOrEqual(0);
    expect(stagedIndex).toBeGreaterThan(attachedIndex);
    expect(liveIndex).toBeGreaterThan(stagedIndex);
  });

  it("rejects protocol v1 for prompt runs and servers without a persistent projector", async () => {
    const workspacePath = await mkdtemp(join(tmpdir(), "agent-relay-snapshot-reject-"));
    temporaryDirectories.push(workspacePath);
    const now = Date.now() / 1_000;
    const thread = {
      id: "snapshot-reject",
      createdAt: now,
      cwd: workspacePath,
      modelProvider: "proxy",
      name: "Snapshot reject",
      preview: "Snapshot reject",
      source: "app",
      status: { type: "active" },
      turns: [],
      updatedAt: now,
    };
    const appServer = {
      onNotification: () => () => undefined,
      onRequest: () => () => undefined,
      readThread: vi.fn<() => Promise<unknown>>(async () => thread),
      resumeThread: vi.fn<() => Promise<unknown>>(async () => thread),
    };
    const store = await createRelayStateStore(join(workspacePath, "relay-state.db"));
    const projectedApp = createApp({
      appServer: appServer as never,
      relayStateStore: store,
      runtimeId: "snapshot-reject-runtime",
      workspacePath,
    });
    const promptResponse = await projectedApp.request("/v1/threads/snapshot-reject/runs/stream", {
      body: JSON.stringify({ prompt: "hello", syncProtocol: 1 }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(promptResponse.status).toBe(400);
    expect(await promptResponse.json()).toMatchObject({
      error: { code: "sync_protocol_unsupported" },
    });

    const aheadResponse = await projectedApp.request(
      "/v1/threads/snapshot-reject?syncProtocol=1&barrierSeq=1&runtimeId=snapshot-reject-runtime",
    );
    expect(aheadResponse.status).toBe(409);
    expect(await aheadResponse.json()).toMatchObject({
      error: { code: "sync_snapshot_barrier_ahead" },
    });

    const legacyApp = createApp({ appServer: appServer as never, workspacePath });
    const unavailableResponse = await legacyApp.request("/v1/threads/snapshot-reject/runs/stream", {
      body: JSON.stringify({ syncProtocol: 1 }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(unavailableResponse.status).toBe(409);
    expect(await unavailableResponse.json()).toMatchObject({
      error: { code: "sync_protocol_unavailable" },
    });
  });

  it("closes protocol v1 with a clear error when staged events exceed the safety limit", async () => {
    const workspacePath = await mkdtemp(join(tmpdir(), "agent-relay-snapshot-overflow-"));
    temporaryDirectories.push(workspacePath);
    const store = await createRelayStateStore(join(workspacePath, "relay-state.db"));
    const notificationHandlers = new Set<(notification: never) => void>();
    const now = Date.now() / 1_000;
    const thread = {
      id: "snapshot-overflow",
      createdAt: now,
      cwd: workspacePath,
      modelProvider: "proxy",
      name: "Snapshot overflow",
      preview: "Snapshot overflow",
      source: "app",
      status: { type: "active" },
      turns: [],
      updatedAt: now,
    };
    const appServer = {
      onNotification(handler: (notification: never) => void) {
        notificationHandlers.add(handler);
        return () => notificationHandlers.delete(handler);
      },
      onRequest: () => () => undefined,
      readThread: vi.fn<() => Promise<unknown>>(async () => thread),
    };
    const app = createApp({
      appServer: appServer as never,
      relayStateStore: store,
      workspacePath,
    });
    const replayGate = gateNextReplay(store);

    const response = await app.request("/v1/threads/snapshot-overflow/runs/stream", {
      body: JSON.stringify({ syncProtocol: 1 }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    const reader = response.body!.getReader();
    await replayGate.started.promise;
    emit(notificationHandlers, {
      method: "item/agentMessage/delta",
      params: {
        delta: "x".repeat(1024 * 1024),
        itemId: "assistant-overflow",
        threadId: "snapshot-overflow",
        turnId: "turn-overflow",
      },
    });
    await waitForLatestSeq(store, 2);
    replayGate.release.resolve();
    const body = await withTimeout(readRemaining(reader), 5_000);

    expect(response.status).toBe(200);
    expect(body).not.toContain("thread.sync.attached");
    expect(body).toContain('"code":"stream_snapshot_buffer_overflow"');
  });

  it("loads complete app-server turns for a cold barrier snapshot", async () => {
    const workspacePath = await mkdtemp(join(tmpdir(), "agent-relay-cold-snapshot-"));
    temporaryDirectories.push(workspacePath);
    const store = await createRelayStateStore(join(workspacePath, "relay-state.db"));
    const notificationHandlers = new Set<(notification: never) => void>();
    const now = Date.now() / 1_000;
    const baseThread = {
      id: "cold-snapshot-thread",
      createdAt: now,
      cwd: workspacePath,
      modelProvider: "proxy",
      name: "Cold snapshot",
      preview: "Cold snapshot",
      source: "app",
      status: { type: "active" },
      updatedAt: now,
    };
    const readThread = vi.fn<
      (_threadId: string, options?: { includeTurns?: boolean }) => Promise<unknown>
    >(async (_threadId, options) => ({
      ...baseThread,
      turns: options?.includeTurns
        ? [
            {
              id: "cold-turn",
              completedAt: null,
              items: [
                {
                  id: "cold-user",
                  content: [{ type: "text", text: "Earlier question", text_elements: [] }],
                  type: "userMessage",
                },
                { id: "cold-assistant", text: "Earlier answer", type: "agentMessage" },
              ],
              startedAt: now,
              status: "inProgress",
            },
          ]
        : [],
    }));
    const appServer = {
      onNotification(handler: (notification: never) => void) {
        notificationHandlers.add(handler);
        return () => notificationHandlers.delete(handler);
      },
      onRequest: () => () => undefined,
      readThread,
      resumeThread: vi.fn<() => Promise<unknown>>(async () => ({ ...baseThread, turns: [] })),
    };
    const app = createApp({
      appServer: appServer as never,
      relayStateStore: store,
      syncRuntimeMode: "shared_live",
      workspacePath,
    });

    emit(notificationHandlers, {
      method: "turn/started",
      params: { threadId: "cold-snapshot-thread", turnId: "cold-turn" },
    });
    emit(notificationHandlers, {
      method: "item/agentMessage/delta",
      params: {
        delta: "Stale cached answer",
        itemId: "cold-assistant",
        threadId: "cold-snapshot-thread",
        turnId: "cold-turn",
      },
    });
    await waitForStoredEvent(store, "thread.message.delta");

    const response = await app.request("/v1/threads/cold-snapshot-thread/runs/stream", {
      body: JSON.stringify({ syncProtocol: 1 }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    const reader = response.body!.getReader();
    const attachedPrefix = await readUntil(reader, '"type":"thread.sync.attached"');
    const attachedPayload = JSON.parse(
      attachedPrefix
        .split(/\r?\n/)
        .find((line) => line.startsWith("data:"))!
        .slice("data:".length)
        .trim(),
    ) as { barrierSeq: number; runtimeId: string };
    const snapshot = await app.request(
      `/v1/threads/cold-snapshot-thread?syncProtocol=1&barrierSeq=${attachedPayload.barrierSeq}&runtimeId=${encodeURIComponent(attachedPayload.runtimeId)}`,
    );
    const snapshotBody = (await snapshot.json()) as {
      messages: Array<{ content: string; state: string }>;
      snapshotSeq: number;
    };

    expect(snapshot.status).toBe(200);
    expect(snapshotBody.snapshotSeq).toBe(attachedPayload.barrierSeq);
    expect(snapshotBody.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ content: "Earlier question", state: "completed" }),
        expect.objectContaining({ content: "Earlier answer", state: "streaming" }),
      ]),
    );
    expect(snapshotBody.messages).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ content: "Stale cached answer" })]),
    );
    expect(readThread).toHaveBeenCalledWith("cold-snapshot-thread", { includeTurns: true });

    emit(notificationHandlers, {
      method: "turn/completed",
      params: {
        threadId: "cold-snapshot-thread",
        turn: { id: "cold-turn", items: [], status: "completed" },
        turnId: "cold-turn",
      },
    });
    await readRemaining(reader);
  });

  it("supersedes stale passive streams per paired client without affecting another client", async () => {
    const workspacePath = await mkdtemp(join(tmpdir(), "agent-relay-stream-supersede-"));
    temporaryDirectories.push(workspacePath);
    const store = await createRelayStateStore(join(workspacePath, "relay-state.db"));
    const sessions = await createTursoPairingSessionStore(":memory:");
    const expiresAt = Date.now() + 60_000;
    await sessions.createSession("token-a", { clientSessionId: "phone-a", expiresAt });
    await sessions.createSession("token-b", { clientSessionId: "phone-b", expiresAt });
    const notificationHandlers = new Set<(notification: never) => void>();
    const requestHandlers = new Set<(request: never) => void>();
    const now = Date.now() / 1_000;
    const appThread = (threadId: string) => ({
      id: threadId,
      createdAt: now,
      cwd: workspacePath,
      modelProvider: "proxy",
      name: `Thread ${threadId}`,
      preview: `Thread ${threadId}`,
      source: "app",
      status: { type: "active" },
      turns: [],
      updatedAt: now,
    });
    const appServer = {
      onNotification(handler: (notification: never) => void) {
        notificationHandlers.add(handler);
        return () => notificationHandlers.delete(handler);
      },
      onRequest(handler: (request: never) => void) {
        requestHandlers.add(handler);
        return () => requestHandlers.delete(handler);
      },
      readThread: vi.fn<(threadId: string) => Promise<unknown>>(async (threadId) =>
        appThread(threadId),
      ),
      resumeThread: vi.fn<
        (params: { excludeTurns?: boolean; threadId: string }) => Promise<unknown>
      >(async ({ threadId }) => appThread(threadId)),
    };
    const app = createApp({
      appServer: appServer as never,
      pairing: {
        createClientToken: () => "unused-token",
        hashClientToken: (token) => token,
        sessions,
        tokenTtlMs: 60_000,
      },
      relayStateStore: store,
      runtimeId: "runtime-shared",
      syncRuntimeMode: "shared_live",
      workspacePath,
    });
    const request = (token: string, threadId = "shared-thread") =>
      app.request(`/v1/threads/${threadId}/runs/stream`, {
        body: JSON.stringify({ afterSeq: 0 }),
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        method: "POST",
      });

    const first = await request("token-a");
    expect(first.status).toBe(200);
    const firstClosed = first.text();
    await sessions.rotateSession("token-a", "token-a2", {
      clientSessionId: "phone-a",
      expiresAt,
    });
    const second = await request("token-a2");
    expect(second.status).toBe(200);
    await expect(withTimeout(firstClosed)).resolves.toEqual(expect.any(String));

    const secondClosed = second.text();
    const activeA = await request("token-a2");
    expect(activeA.status).toBe(200);
    await expect(withTimeout(secondClosed)).resolves.toEqual(expect.any(String));
    const activeB = await request("token-b");
    expect(activeB.status).toBe(200);

    const activeAClosed = activeA.text();
    const otherTaskA = await request("token-a2", "other-thread");
    expect(otherTaskA.status).toBe(200);
    await expect(withTimeout(activeAClosed)).resolves.toEqual(expect.any(String));
    const otherTaskAClosed = otherTaskA.text();
    const replacementA = await request("token-a2");
    expect(replacementA.status).toBe(200);
    await expect(withTimeout(otherTaskAClosed)).resolves.toEqual(expect.any(String));

    emit(notificationHandlers, {
      method: "turn/started",
      params: { threadId: "shared-thread", turnId: "turn-shared" },
    });
    emit(notificationHandlers, {
      method: "item/agentMessage/delta",
      params: {
        delta: "shared live output",
        itemId: "assistant-shared",
        threadId: "shared-thread",
        turnId: "turn-shared",
      },
    });
    emit(notificationHandlers, {
      method: "turn/completed",
      params: {
        threadId: "shared-thread",
        turn: { id: "turn-shared", items: [], status: "completed" },
        turnId: "turn-shared",
      },
    });
    const [bodyA, bodyB] = await Promise.all([replacementA.text(), activeB.text()]);

    expect(bodyA).toContain("shared live output");
    expect(bodyB).toContain("shared live output");
    expect(appServer.resumeThread).toHaveBeenCalledWith({
      excludeTurns: true,
      threadId: "other-thread",
    });
  });

  it("keeps an idle Desktop subscription open for the next external turn", async () => {
    const workspacePath = await mkdtemp(join(tmpdir(), "agent-relay-idle-stream-"));
    temporaryDirectories.push(workspacePath);
    const store = await createRelayStateStore(join(workspacePath, "relay-state.db"));
    const notificationHandlers = new Set<(notification: never) => void>();
    const requestHandlers = new Set<(request: never) => void>();
    const now = Date.now() / 1_000;
    const desktopThread = {
      id: "idle-desktop-thread",
      createdAt: now,
      cwd: workspacePath,
      modelProvider: "proxy",
      name: "Idle Desktop thread",
      preview: "Idle Desktop thread",
      source: "vscode",
      status: { type: "idle" },
      turns: [],
      updatedAt: now,
    };
    const appServer = {
      onNotification(handler: (notification: never) => void) {
        notificationHandlers.add(handler);
        return () => notificationHandlers.delete(handler);
      },
      onRequest(handler: (request: never) => void) {
        requestHandlers.add(handler);
        return () => requestHandlers.delete(handler);
      },
      readThread: vi.fn<() => Promise<unknown>>(async () => desktopThread),
      resumeThread: vi.fn<() => Promise<unknown>>(async () => desktopThread),
    };
    const app = createApp({
      appServer: appServer as never,
      relayStateStore: store,
      runtimeId: "runtime-shared",
      syncRuntimeMode: "shared_live",
      workspacePath,
    });

    const response = await app.request("/v1/threads/idle-desktop-thread/runs/stream", {
      body: JSON.stringify({}),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    const body = response.text();
    await new Promise((resolve) => setTimeout(resolve, 20));
    emit(notificationHandlers, {
      method: "turn/started",
      params: { threadId: "idle-desktop-thread", turnId: "turn-after-idle" },
    });
    emit(notificationHandlers, {
      method: "item/agentMessage/delta",
      params: {
        delta: "arrived after idle",
        itemId: "assistant-after-idle",
        threadId: "idle-desktop-thread",
        turnId: "turn-after-idle",
      },
    });
    emit(notificationHandlers, {
      method: "turn/completed",
      params: {
        threadId: "idle-desktop-thread",
        turn: { id: "turn-after-idle", items: [], status: "completed" },
        turnId: "turn-after-idle",
      },
    });

    expect(response.status).toBe(200);
    expect(await withTimeout(body)).toContain("arrived after idle");
  });

  it("reports a clear error when the Relay connection cannot subscribe to a Desktop thread", async () => {
    const workspacePath = await mkdtemp(join(tmpdir(), "agent-relay-subscription-error-"));
    temporaryDirectories.push(workspacePath);
    const store = await createRelayStateStore(join(workspacePath, "relay-state.db"));
    const appServer = {
      onNotification: () => () => undefined,
      onRequest: () => () => undefined,
      readThread: vi.fn<() => Promise<unknown>>(async () => ({
        id: "desktop-thread",
        createdAt: Date.now() / 1_000,
        cwd: workspacePath,
        modelProvider: "proxy",
        name: "Desktop thread",
        preview: "Desktop thread",
        source: "app",
        status: { type: "active" },
        turns: [],
        updatedAt: Date.now() / 1_000,
      })),
      resumeThread: vi.fn<() => Promise<never>>(async () => {
        throw new Error("subscription rejected");
      }),
    };
    const app = createApp({
      appServer: appServer as never,
      relayStateStore: store,
      runtimeId: "runtime-shared",
      syncRuntimeMode: "shared_live",
      workspacePath,
    });

    const response = await app.request("/v1/threads/desktop-thread/runs/stream", {
      body: JSON.stringify({}),
      headers: { "content-type": "application/json" },
      method: "POST",
    });

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      error: {
        code: "desktop_sync_subscription_failed",
        message: expect.stringContaining("subscription rejected"),
      },
    });
  });
});

function emit(handlers: Set<(value: never) => void>, value: unknown) {
  for (const handler of handlers) {
    handler(value as never);
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs = 1_000) {
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("Timed out waiting for stream closure.")),
      timeoutMs,
    );
    void promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timeout);
        reject(error);
      },
    );
  });
}

async function waitForStoredEvent(
  store: Awaited<ReturnType<typeof createRelayStateStore>>,
  type: string,
) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await store.listEventsAfter(0)).some((event) => event.type === type)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${type}.`);
}

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, marker: string) {
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes(marker)) {
    const chunk = await reader.read();
    if (chunk.done) {
      throw new Error(`Stream closed before ${marker}.`);
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  return text;
}

async function readRemaining(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) {
      return `${text}${decoder.decode()}`;
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
}

function gateNextReplay(store: Awaited<ReturnType<typeof createRelayStateStore>>) {
  const started = deferred<void>();
  const release = deferred<void>();
  const listEventsAfter = store.listEventsAfter.bind(store);
  let gated = false;
  vi.spyOn(store, "listEventsAfter").mockImplementation(async (...args) => {
    if (!gated) {
      gated = true;
      started.resolve();
      await release.promise;
    }
    return listEventsAfter(...args);
  });
  return { release, started };
}

async function waitForLatestSeq(
  store: Awaited<ReturnType<typeof createRelayStateStore>>,
  minimumSeq: number,
) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await store.latestSeq()) >= minimumSeq) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for runtime event sequence ${minimumSeq}.`);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}
