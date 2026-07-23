import { setTimeout as delay } from "node:timers/promises";

import { describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";
import { ThreadSummarySchema } from "../src/api-schema.js";
import type { AppServerThread, AppServerTurn, CodexAppServerClient } from "../src/app-server.js";
import { createTursoPairingSessionStore } from "../src/pairing-store.js";
import { createRelayStateStore } from "../src/relay-state-store.js";
import {
  createThreadCommandSequencer,
  type ThreadCommandAdapter,
} from "../src/thread-command-sequencer.js";

describe("stage 4 cross-client synchronization", () => {
  it("does not start a second turn or hang when a completed client message is retried", async () => {
    const store = await createRelayStateStore(":memory:");
    await store.upsertThreadRuntimeOwner({
      owner: "relay",
      runtimeId: "runtime-relay",
      threadId: "thread-idempotent",
    });
    const completedTurn = turn("turn-idempotent", "completed");
    const startTurn = vi.fn<CodexAppServerClient["startTurn"]>(async () => completedTurn);
    const appServer = appServerFixture({
      readThread: async () => thread("thread-idempotent", "idle"),
      startTurn,
    });
    const app = createApp({
      appServer: appServer.client as never,
      relayStateStore: store,
      runtimeId: "runtime-relay",
      syncRuntimeMode: "relay_private",
      workspacePath: "/tmp",
    });
    const request = () =>
      app.request("/v1/threads/thread-idempotent/runs/stream", {
        body: JSON.stringify({
          clientUserMessageId: "phone-message-idempotent",
          prompt: "Run exactly once",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });

    const first = await request();
    await expect(withTimeout(first.text(), 1_000)).resolves.toContain("thread.state.changed");
    const retry = await request();
    await expect(withTimeout(retry.text(), 1_000)).resolves.toEqual(expect.any(String));

    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);
    expect(startTurn).toHaveBeenCalledTimes(1);
    await expect(store.listQueuedInputs({ threadId: "thread-idempotent" })).resolves.toEqual([
      expect.objectContaining({
        acceptedAs: "start",
        clientUserMessageId: "phone-message-idempotent",
        status: "completed",
        turnId: "turn-idempotent",
      }),
    ]);
  });

  it("serializes simultaneous idle submissions so only one starts and the other queues", async () => {
    const store = await createRelayStateStore(":memory:");
    let state: "active" | "idle" = "idle";
    const startTurn = vi.fn<ThreadCommandAdapter["startTurn"]>(async () => {
      state = "active";
      return { kind: "started", turnId: "turn-first" };
    });
    const adapter: ThreadCommandAdapter = {
      inspectThread: vi.fn<ThreadCommandAdapter["inspectThread"]>(async () =>
        state === "idle"
          ? { mode: "idle" as const }
          : { mode: "active" as const, turnId: "turn-first" },
      ),
      startTurn,
      steerTurn: vi.fn<ThreadCommandAdapter["steerTurn"]>(async () => ({
        kind: "steered" as const,
      })),
    };
    const sequencer = createThreadCommandSequencer({ adapter, store });

    const [desktop, mobile] = await Promise.all([
      sequencer.acceptCommand({
        clientUserMessageId: "desktop-message",
        originClientId: "desktop",
        payload: { prompt: "desktop" },
        runtimeId: "runtime-shared",
        threadId: "thread-race",
      }),
      sequencer.acceptCommand({
        clientUserMessageId: "mobile-message",
        originClientId: "mobile",
        payload: { prompt: "mobile" },
        runtimeId: "runtime-shared",
        threadId: "thread-race",
      }),
    ]);

    expect(startTurn).toHaveBeenCalledTimes(1);
    expect([desktop.acceptedAs, mobile.acceptedAs].sort()).toEqual(["queued", "start"]);
    expect([desktop.status, mobile.status].sort()).toEqual(["completed", "queued"]);
  });

  it("persists active-thread input and lists it after the app is recreated", async () => {
    const store = await createRelayStateStore(":memory:");
    await store.upsertThreadRuntimeOwner({
      owner: "relay",
      runtimeId: "runtime-relay",
      threadId: "thread-active",
    });
    const activeTurn = turn("turn-active", "running");
    const createServer = () =>
      appServerFixture({
        readThread: async () => thread("thread-active", "running", [activeTurn]),
      }).client;
    const app = createApp({
      appServer: createServer() as never,
      relayStateStore: store,
      runtimeId: "runtime-relay",
      syncRuntimeMode: "relay_private",
      workspacePath: "/tmp",
    });

    const submitted = await app.request("/v1/threads/thread-active/input", {
      body: JSON.stringify({
        clientUserMessageId: "phone-message-queued",
        prompt: "Run after the active turn",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    const submittedBody = await submitted.json();

    expect(submitted.status).toBe(202);
    expect(submittedBody).toMatchObject({
      acceptedAs: "queued",
      input: {
        acceptedAs: "queued",
        clientUserMessageId: "phone-message-queued",
        status: "queued",
      },
      queueLength: 1,
    });
    await expect(store.listQueuedInputs({ threadId: "thread-active" })).resolves.toEqual([
      expect.objectContaining({
        clientUserMessageId: "phone-message-queued",
        status: "queued",
      }),
    ]);

    const restarted = createApp({
      appServer: createServer() as never,
      relayStateStore: store,
      runtimeId: "runtime-relay",
      syncRuntimeMode: "relay_private",
      workspacePath: "/tmp",
    });
    const listed = await restarted.request("/v1/threads/thread-active/input");
    await expect(listed.json()).resolves.toMatchObject({
      inputs: [
        {
          acceptedAs: "queued",
          clientUserMessageId: "phone-message-queued",
          status: "queued",
        },
      ],
      queueLength: 1,
    });
  });

  it("steers an active turn when the client preference requests steering", async () => {
    const store = await createRelayStateStore(":memory:");
    await store.upsertThreadRuntimeOwner({
      owner: "relay",
      runtimeId: "runtime-relay",
      threadId: "thread-steer-preference",
    });
    const activeTurn = turn("turn-steer-preference", "running");
    const appServer = appServerFixture({
      readThread: async () => thread("thread-steer-preference", "running", [activeTurn]),
    });
    const app = createApp({
      appServer: appServer.client as never,
      relayStateStore: store,
      runtimeId: "runtime-relay",
      syncRuntimeMode: "relay_private",
      workspacePath: "/tmp",
    });

    const response = await app.request("/v1/threads/thread-steer-preference/input", {
      body: JSON.stringify({
        activeBehavior: "steer",
        clientUserMessageId: "steer-preference-message",
        prompt: "Adjust the current turn",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({
      acceptedAs: "steering",
      input: { status: "completed", turnId: "turn-steer-preference" },
      queueLength: 0,
    });
    expect(appServer.client.steerTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        clientUserMessageId: "steer-preference-message",
        expectedTurnId: "turn-steer-preference",
      }),
    );
  });

  it("drains one durable input after the active turn reaches a terminal state", async () => {
    const store = await createRelayStateStore(":memory:");
    await store.upsertThreadRuntimeOwner({
      owner: "relay",
      runtimeId: "runtime-relay",
      threadId: "thread-drain",
    });
    let status: "idle" | "running" = "running";
    const startTurn = vi.fn<CodexAppServerClient["startTurn"]>(async () => {
      status = "running";
      return turn("turn-from-queue", "running");
    });
    const appServer = appServerFixture({
      readThread: async () =>
        thread(
          "thread-drain",
          status,
          status === "running" ? [turn("turn-active", "running")] : [],
        ),
      startTurn,
    });
    const app = createApp({
      appServer: appServer.client as never,
      relayStateStore: store,
      runtimeId: "runtime-relay",
      syncRuntimeMode: "relay_private",
      workspacePath: "/tmp",
    });
    const submitted = await app.request("/v1/threads/thread-drain/input", {
      body: JSON.stringify({
        clientUserMessageId: "queued-for-drain",
        prompt: "Start after terminal",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(submitted.status).toBe(202);
    expect(startTurn).not.toHaveBeenCalled();
    const attached = await app.request("/v1/threads/thread-drain/runs/stream", {
      body: JSON.stringify({ afterSeq: 0 }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    const attachedBody = attached.text();

    status = "idle";
    appServer.emitNotification({
      method: "turn/completed",
      params: {
        threadId: "thread-drain",
        turn: turn("turn-active", "completed"),
        turnId: "turn-active",
      },
    });
    await waitUntil(() => startTurn.mock.calls.length === 1);
    await expect(
      Promise.race([attachedBody.then(() => "closed"), delay(50).then(() => "open")]),
    ).resolves.toBe("open");

    await expect(
      store.getQueuedInputByClientUserMessageId("queued-for-drain"),
    ).resolves.toMatchObject({
      acceptedAs: "start",
      status: "completed",
      turnId: "turn-from-queue",
    });

    status = "idle";
    appServer.emitNotification({
      method: "item/completed",
      params: {
        item: {
          id: "assistant-turn-from-queue",
          text: "completed turn-from-queue",
          type: "agentMessage",
        },
        threadId: "thread-drain",
        turnId: "turn-from-queue",
      },
    });
    appServer.emitNotification({
      method: "turn/completed",
      params: {
        threadId: "thread-drain",
        turn: turn("turn-from-queue", "completed"),
        turnId: "turn-from-queue",
      },
    });
    await expect(withTimeout(attachedBody, 1_000)).resolves.toContain("completed turn-from-queue");

    const stateEvents = (await store.listEventsAfter(0, { threadId: "thread-drain" }))
      .filter((event) => event.type === "thread.state.changed")
      .map((event) => event.payload)
      .filter((payload): payload is { thread: { state: string } } =>
        Boolean(
          payload &&
          typeof payload === "object" &&
          !Array.isArray(payload) &&
          payload.thread &&
          typeof payload.thread === "object" &&
          !Array.isArray(payload.thread) &&
          typeof payload.thread.state === "string",
        ),
      );
    expect(stateEvents.map((event) => event.thread.state)).toEqual([
      "running",
      "running",
      "completed",
    ]);
  });

  it("waits for an in-flight queued input before handling turn completion", async () => {
    const store = await createRelayStateStore(":memory:");
    await store.upsertThreadRuntimeOwner({
      owner: "relay",
      runtimeId: "runtime-relay",
      threadId: "thread-queue-completion-race",
    });
    let status: "idle" | "running" = "running";
    const queuedInputPersistenceStarted = deferred<void>();
    const releaseQueuedInputPersistence = deferred<void>();
    const completionQueueCheckStarted = deferred<void>();
    const createQueuedInput = store.createQueuedInput.bind(store);
    store.createQueuedInput = async (input) => {
      if (input.clientUserMessageId === "queued-during-completion") {
        queuedInputPersistenceStarted.resolve();
        await releaseQueuedInputPersistence.promise;
      }
      return createQueuedInput(input);
    };
    const listQueuedInputs = store.listQueuedInputs.bind(store);
    store.listQueuedInputs = async (options) => {
      if (options?.limit === 1 && options.statuses?.length === 1) {
        completionQueueCheckStarted.resolve();
      }
      return listQueuedInputs(options);
    };
    const startTurn = vi.fn<CodexAppServerClient["startTurn"]>(async () => {
      status = "running";
      return turn("turn-from-raced-queue", "running");
    });
    const appServer = appServerFixture({
      readThread: async () =>
        thread(
          "thread-queue-completion-race",
          status,
          status === "running" ? [turn("turn-active", "running")] : [],
        ),
      startTurn,
    });
    const app = createApp({
      appServer: appServer.client as never,
      relayStateStore: store,
      runtimeId: "runtime-relay",
      syncRuntimeMode: "relay_private",
      workspacePath: "/tmp",
    });

    const submitted = app.request("/v1/threads/thread-queue-completion-race/input", {
      body: JSON.stringify({
        clientUserMessageId: "queued-during-completion",
        prompt: "Do not strand this input",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    await queuedInputPersistenceStarted.promise;

    status = "idle";
    appServer.emitNotification({
      method: "turn/completed",
      params: {
        threadId: "thread-queue-completion-race",
        turn: turn("turn-active", "completed"),
        turnId: "turn-active",
      },
    });
    await expect(
      Promise.race([
        completionQueueCheckStarted.promise.then(() => "checked"),
        delay(25).then(() => "waiting"),
      ]),
    ).resolves.toBe("waiting");

    releaseQueuedInputPersistence.resolve();
    expect((await submitted).status).toBe(202);
    await completionQueueCheckStarted.promise;
    await waitUntil(() => startTurn.mock.calls.length === 1);
    await expect(
      store.getQueuedInputByClientUserMessageId("queued-during-completion"),
    ).resolves.toMatchObject({
      acceptedAs: "start",
      status: "completed",
      turnId: "turn-from-raced-queue",
    });
  });

  it("admits input after an in-flight completion check sees the thread become idle", async () => {
    const store = await createRelayStateStore(":memory:");
    await store.upsertThreadRuntimeOwner({
      owner: "relay",
      runtimeId: "runtime-relay",
      threadId: "thread-completion-input-race",
    });
    let status: "idle" | "running" = "running";
    const completionQueueCheckStarted = deferred<void>();
    const releaseCompletionQueueCheck = deferred<void>();
    const listQueuedInputs = store.listQueuedInputs.bind(store);
    store.listQueuedInputs = async (options) => {
      if (options?.limit === 1 && options.statuses?.length === 1) {
        completionQueueCheckStarted.resolve();
        await releaseCompletionQueueCheck.promise;
      }
      return listQueuedInputs(options);
    };
    const startTurn = vi.fn<CodexAppServerClient["startTurn"]>(async () => {
      status = "running";
      return turn("turn-after-completion-check", "running");
    });
    const appServer = appServerFixture({
      readThread: async () =>
        thread(
          "thread-completion-input-race",
          status,
          status === "running" ? [turn("turn-active", "running")] : [],
        ),
      startTurn,
    });
    const app = createApp({
      appServer: appServer.client as never,
      relayStateStore: store,
      runtimeId: "runtime-relay",
      syncRuntimeMode: "relay_private",
      workspacePath: "/tmp",
    });

    status = "idle";
    appServer.emitNotification({
      method: "turn/completed",
      params: {
        threadId: "thread-completion-input-race",
        turn: turn("turn-active", "completed"),
        turnId: "turn-active",
      },
    });
    await completionQueueCheckStarted.promise;
    const submitted = app.request("/v1/threads/thread-completion-input-race/input", {
      body: JSON.stringify({
        clientUserMessageId: "input-after-completion-check",
        prompt: "Start on the now-idle thread",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    await delay(25);
    expect(startTurn).not.toHaveBeenCalled();

    releaseCompletionQueueCheck.resolve();
    const response = await submitted;
    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({
      acceptedAs: "start",
      queueLength: 0,
    });
    expect(startTurn).toHaveBeenCalledTimes(1);
    await expect(
      store.getQueuedInputByClientUserMessageId("input-after-completion-check"),
    ).resolves.toMatchObject({
      acceptedAs: "start",
      status: "completed",
      turnId: "turn-after-completion-check",
    });
  });

  it("uses the authenticated client id for presence instead of the request body", async () => {
    const sessions = await createTursoPairingSessionStore(":memory:");
    await sessions.createSession("phone-token", {
      clientSessionId: "authenticated-phone",
      expiresAt: Date.now() + 60_000,
    });
    const appServer = appServerFixture({
      readThread: async () => thread("thread-presence", "idle"),
    });
    const app = createApp({
      appServer: appServer.client as never,
      pairing: {
        createClientToken: () => "unused",
        hashClientToken: (token) => token,
        sessions,
        tokenTtlMs: 60_000,
      },
    });
    const authorization = { authorization: "Bearer phone-token" };

    const heartbeat = await app.request("/v1/threads/thread-presence/presence", {
      body: JSON.stringify({
        clientId: "spoofed-client",
        lastConfirmedSeq: 42,
        state: "composing",
      }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    });

    expect(heartbeat.status).toBe(200);
    await expect(heartbeat.json()).resolves.toMatchObject({
      presence: [
        {
          clientId: "authenticated-phone",
          evidence: "client_heartbeat",
          lastConfirmedSeq: 42,
          state: "composing",
          threadId: "thread-presence",
        },
      ],
    });
    const listed = await app.request("/v1/threads/thread-presence/presence", {
      headers: authorization,
    });
    await expect(listed.json()).resolves.toMatchObject({
      presence: [{ clientId: "authenticated-phone" }],
    });

    const removed = await app.request("/v1/threads/thread-presence/presence", {
      body: JSON.stringify({ clientId: "spoofed-client" }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "DELETE",
    });
    expect(removed.status).toBe(200);
    await expect(removed.json()).resolves.toEqual({
      presence: [],
      selfClientId: "authenticated-phone",
    });
  });

  it("only reports verified shared runtime presence while Relay is connected", async () => {
    let connected = false;
    const appServer = appServerFixture({
      isConnected: () => connected,
      readThread: async () => thread("thread-runtime-presence", "idle"),
    });
    const app = createApp({
      appServer: appServer.client as never,
      runtimeId: "runtime-shared",
      syncRuntimeMode: "shared_live",
    });

    const disconnected = await app.request("/v1/threads/thread-runtime-presence/presence");
    await expect(disconnected.json()).resolves.toEqual({
      presence: [],
      selfClientId: "local-client",
    });

    connected = true;
    const connectedResponse = await app.request("/v1/threads/thread-runtime-presence/presence");
    await expect(connectedResponse.json()).resolves.toMatchObject({
      presence: [{ evidence: "runtime_connected" }],
    });

    connected = false;
    const reset = await app.request("/v1/threads/thread-runtime-presence/presence");
    await expect(reset.json()).resolves.toEqual({
      presence: [],
      selfClientId: "local-client",
    });
  });

  it("allows one authenticated client to claim approval and keeps resolution idempotent", async () => {
    const sessions = await createTursoPairingSessionStore(":memory:");
    await Promise.all([
      sessions.createSession("phone-a-token", {
        clientSessionId: "phone-a",
        expiresAt: Date.now() + 60_000,
      }),
      sessions.createSession("phone-b-token", {
        clientSessionId: "phone-b",
        expiresAt: Date.now() + 60_000,
      }),
    ]);
    const store = await createRelayStateStore(":memory:");
    await store.upsertThreadRuntimeOwner({
      owner: "relay",
      runtimeId: "runtime-relay",
      threadId: "thread-approval",
    });
    let status: "completed" | "idle" | "running" = "idle";
    const responseGate = deferred<void>();
    const activeTurn = turn("turn-approval", "running");
    const respondToRequest = vi.fn<CodexAppServerClient["respondToRequest"]>(async () => {
      await responseGate.promise;
      status = "completed";
      appServer.emitNotification({
        method: "turn/completed",
        params: {
          status: "completed",
          threadId: "thread-approval",
          turn: turn("turn-approval", "completed"),
          turnId: "turn-approval",
        },
      });
    });
    const appServer = appServerFixture({
      readThread: async () =>
        thread(
          "thread-approval",
          status,
          status === "running"
            ? [activeTurn]
            : status === "completed"
              ? [turn("turn-approval", "completed")]
              : [],
        ),
      respondToRequest,
      startTurn: vi.fn<CodexAppServerClient["startTurn"]>(async () => {
        status = "running";
        queueMicrotask(() => {
          appServer.emitRequest({
            id: 91,
            method: "item/commandExecution/requestApproval",
            params: {
              command: "pnpm test",
              threadId: "thread-approval",
              turnId: "turn-approval",
            },
          });
        });
        return activeTurn;
      }),
    });
    const app = createApp({
      appServer: appServer.client as never,
      pairing: {
        createClientToken: () => "unused",
        hashClientToken: (token) => token,
        sessions,
        tokenTtlMs: 60_000,
      },
      relayStateStore: store,
      runtimeId: "runtime-relay",
      syncRuntimeMode: "relay_private",
      workspacePath: "/tmp",
    });
    const stream = await app.request("/v1/threads/thread-approval/runs/stream", {
      body: JSON.stringify({
        clientUserMessageId: "approval-turn-message",
        prompt: "Request approval",
      }),
      headers: {
        authorization: "Bearer phone-a-token",
        "content-type": "application/json",
      },
      method: "POST",
    });
    await waitUntil(async () =>
      (await store.listEventsAfter(0, { threadId: "thread-approval" })).some(
        (event) => event.type === "thread.message.created" && event.eventId.includes("approval"),
      ),
    );

    const approve = (token: string, decision = "approve") =>
      app.request("/v1/approvals/approval-91", {
        body: JSON.stringify({ decision }),
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        method: "POST",
      });
    const first = approve("phone-a-token");
    await waitUntil(() => respondToRequest.mock.calls.length === 1);
    const competing = await Promise.race([
      Promise.resolve(approve("phone-b-token")).then((response) => ({
        kind: "response" as const,
        response,
      })),
      delay(300).then(() => ({ kind: "timeout" as const })),
    ]);
    responseGate.resolve();
    const firstResponse = await first;
    await withTimeout(stream.text(), 1_000);

    expect(competing.kind).toBe("response");
    if (competing.kind !== "response") {
      throw new Error(
        "Competing approval did not fail immediately after another client claimed it.",
      );
    }
    expect(competing.response.status).toBe(409);
    await expect(competing.response.json()).resolves.toMatchObject({
      error: { code: "approval_claimed" },
    });

    expect(firstResponse.status).toBe(200);
    const retry = await approve("phone-b-token");
    expect(retry.status).toBe(200);
    expect(respondToRequest).toHaveBeenCalledTimes(1);
  });

  it("deduplicates concurrent approval retries from the same authenticated client", async () => {
    const sessions = await createTursoPairingSessionStore(":memory:");
    await sessions.createSession("phone-token", {
      clientSessionId: "phone-a",
      expiresAt: Date.now() + 60_000,
    });
    const store = await createRelayStateStore(":memory:");
    await store.upsertThreadRuntimeOwner({
      owner: "relay",
      runtimeId: "runtime-relay",
      threadId: "thread-approval-retry",
    });
    const responseGate = deferred<void>();
    let status: "idle" | "running" = "idle";
    const activeTurn = turn("turn-approval-retry", "running");
    const respondToRequest = vi.fn<CodexAppServerClient["respondToRequest"]>(async () => {
      await responseGate.promise;
    });
    const appServer = appServerFixture({
      readThread: async () =>
        thread("thread-approval-retry", status, status === "running" ? [activeTurn] : []),
      respondToRequest,
      startTurn: vi.fn<CodexAppServerClient["startTurn"]>(async () => {
        status = "running";
        queueMicrotask(() => {
          appServer.emitRequest({
            id: 92,
            method: "item/commandExecution/requestApproval",
            params: {
              command: "pnpm test",
              threadId: "thread-approval-retry",
              turnId: "turn-approval-retry",
            },
          });
        });
        return activeTurn;
      }),
    });
    const app = createApp({
      appServer: appServer.client as never,
      pairing: {
        createClientToken: () => "unused",
        hashClientToken: (token) => token,
        sessions,
        tokenTtlMs: 60_000,
      },
      relayStateStore: store,
      runtimeId: "runtime-relay",
      syncRuntimeMode: "relay_private",
      workspacePath: "/tmp",
    });
    const stream = await app.request("/v1/threads/thread-approval-retry/runs/stream", {
      body: JSON.stringify({
        clientUserMessageId: "approval-retry-turn",
        prompt: "Request approval once",
      }),
      headers: {
        authorization: "Bearer phone-token",
        "content-type": "application/json",
      },
      method: "POST",
    });
    await waitUntil(async () =>
      (await store.listEventsAfter(0, { threadId: "thread-approval-retry" })).some((event) =>
        event.eventId.includes("approval"),
      ),
    );

    const approve = () =>
      app.request("/v1/approvals/approval-92", {
        body: JSON.stringify({ decision: "approve" }),
        headers: {
          authorization: "Bearer phone-token",
          "content-type": "application/json",
        },
        method: "POST",
      });
    const first = approve();
    await waitUntil(() => respondToRequest.mock.calls.length === 1);
    const retry = approve();
    await delay(20);
    expect(respondToRequest).toHaveBeenCalledTimes(1);

    responseGate.resolve();
    const [firstResponse, retryResponse] = await Promise.all([first, retry]);
    expect(firstResponse.status).toBe(200);
    expect(retryResponse.status).toBe(200);
    expect(respondToRequest).toHaveBeenCalledTimes(1);
    appServer.emitNotification({
      method: "turn/completed",
      params: {
        threadId: "thread-approval-retry",
        turn: turn("turn-approval-retry", "completed"),
        turnId: "turn-approval-retry",
      },
    });
    await withTimeout(stream.text(), 1_000);
  });

  it("replays an unrecoverable approval request as expired after Relay restarts", async () => {
    const store = await createRelayStateStore(":memory:");
    const summary = ThreadSummarySchema.parse({
      createdAt: "2026-07-22T00:00:00.000Z",
      id: "thread-stale-approval",
      state: "running",
      title: "Stale approval",
      updatedAt: "2026-07-22T00:00:01.000Z",
    });
    await store.appendEvent({
      eventId: "stale-approval-created",
      payload: {
        request: {
          id: "approval-stale",
          questions: [{ id: "question", question: "Continue?" }],
          threadId: summary.id,
        },
        thread: summary,
        type: "thread.input_request.created",
      },
      runtimeId: "runtime-relay",
      threadId: summary.id,
      type: "thread.input_request.created",
    });
    await store.appendEvent({
      eventId: "stale-approval-terminal",
      payload: {
        thread: { ...summary, state: "completed" },
        type: "thread.state.changed",
      },
      runtimeId: "runtime-relay",
      threadId: summary.id,
      type: "thread.state.changed",
    });
    const appServer = appServerFixture({
      readThread: async () => thread(summary.id, "completed", [turn("turn-stale", "completed")]),
    });
    const app = createApp({
      appServer: appServer.client as never,
      relayStateStore: store,
      runtimeId: "runtime-relay",
      syncRuntimeMode: "relay_private",
      workspacePath: "/tmp",
    });

    const response = await app.request(`/v1/threads/${summary.id}/runs/stream`, {
      body: JSON.stringify({ afterSeq: 0 }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    const body = await withTimeout(response.text(), 1_000);

    expect(body).toContain("thread.input_request.resolved");
    expect(body).not.toContain("thread.input_request.created");
  });

  it("rejects Desktop-private writes but allows an empty-prompt stream attachment", async () => {
    const store = await createRelayStateStore(":memory:");
    await store.upsertThreadRuntimeOwner({
      owner: "desktop",
      runtimeId: "runtime-desktop",
      threadId: "thread-desktop",
    });
    const appServer = appServerFixture({
      readThread: async () => thread("thread-desktop", "idle"),
    });
    const app = createApp({
      appServer: appServer.client as never,
      relayStateStore: store,
      runtimeId: "runtime-relay-private",
      syncRuntimeMode: "desktop_private",
      workspacePath: "/tmp",
    });

    const mutation = await app.request("/v1/threads/thread-desktop/runs/stream", {
      body: JSON.stringify({ prompt: "This must not start" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(mutation.status).toBe(409);
    await expect(mutation.json()).resolves.toMatchObject({
      error: { code: "desktop_thread_read_only" },
    });

    const attachment = await app.request("/v1/threads/thread-desktop/runs/stream", {
      body: JSON.stringify({ afterSeq: 0 }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(attachment.status).toBe(200);
    await expect(withTimeout(attachment.text(), 1_000)).resolves.toContain("thread.state.changed");
    expect(appServer.startTurn).not.toHaveBeenCalled();
  });
});

function appServerFixture(
  options: {
    isConnected?: CodexAppServerClient["isConnected"];
    readThread?: CodexAppServerClient["readThread"];
    respondToRequest?: CodexAppServerClient["respondToRequest"];
    startTurn?: CodexAppServerClient["startTurn"];
  } = {},
) {
  const notificationHandlers = new Set<(notification: never) => void>();
  const requestHandlers = new Set<(request: never) => void>();
  const client = {
    isConnected: options.isConnected ?? (() => true),
    onNotification(handler: (notification: never) => void) {
      notificationHandlers.add(handler);
      return () => notificationHandlers.delete(handler);
    },
    onRequest(handler: (request: never) => void) {
      requestHandlers.add(handler);
      return () => requestHandlers.delete(handler);
    },
    readThread:
      options.readThread ??
      vi.fn<CodexAppServerClient["readThread"]>(async (threadId) => thread(threadId, "idle")),
    rejectRequest: vi.fn<CodexAppServerClient["rejectRequest"]>(async () => undefined),
    respondToRequest:
      options.respondToRequest ??
      vi.fn<CodexAppServerClient["respondToRequest"]>(async () => undefined),
    startTurn:
      options.startTurn ??
      vi.fn<CodexAppServerClient["startTurn"]>(async () => turn("turn-default", "completed")),
    steerTurn: vi.fn<CodexAppServerClient["steerTurn"]>(async () => undefined),
  };
  return {
    client,
    emitNotification(notification: unknown) {
      for (const handler of notificationHandlers) {
        handler(notification as never);
      }
    },
    emitRequest(request: unknown) {
      for (const handler of requestHandlers) {
        handler(request as never);
      }
    },
    respondToRequest: client.respondToRequest,
    startTurn: client.startTurn,
  };
}

function thread(
  id: string,
  status: "completed" | "idle" | "running",
  turns: AppServerTurn[] = [],
): AppServerThread {
  return {
    id,
    createdAt: 100,
    cwd: "/tmp",
    modelProvider: "proxy",
    name: id,
    preview: id,
    source: "app",
    status,
    turns,
    updatedAt: 101,
  };
}

function turn(id: string, status: "completed" | "running"): AppServerTurn {
  return {
    completedAt: status === "completed" ? 101 : null,
    error: null,
    id,
    items:
      status === "completed"
        ? [{ id: `assistant-${id}`, text: `completed ${id}`, type: "agentMessage" }]
        : [],
    startedAt: 100,
    status,
  };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return Promise.race([
    promise,
    delay(timeoutMs).then(() => {
      throw new Error(`Timed out after ${timeoutMs}ms`);
    }),
  ]);
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) {
      throw new Error(`Condition not met within ${timeoutMs}ms`);
    }
    await delay(10);
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}
