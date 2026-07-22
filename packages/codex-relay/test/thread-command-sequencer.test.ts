import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createRelayStateStore } from "../src/relay-state-store.js";
import {
  createThreadCommandSequencer,
  type ThreadCommandAdapter,
  type ThreadCommandState,
} from "../src/thread-command-sequencer.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("thread command sequencer", () => {
  it("serializes side effects for the same thread", async () => {
    const { store } = await createTemporaryStore();
    let signalFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      signalFirstStarted = resolve;
    });
    let releaseFirst!: () => void;
    const firstPaused = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const calls: string[] = [];
    const adapter = idleAdapter();
    adapter.startTurn = vi.fn<ThreadCommandAdapter["startTurn"]>(async (context) => {
      calls.push(context.clientUserMessageId);
      if (context.clientUserMessageId === "message-1") {
        signalFirstStarted();
        await firstPaused;
      }
      return { kind: "started" as const, turnId: `turn-${context.clientUserMessageId}` };
    });
    const sequencer = createThreadCommandSequencer({ adapter, store });

    const first = sequencer.acceptCommand(command("message-1"));
    await firstStarted;
    const second = sequencer.acceptCommand(command("message-2"));
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(["message-1"]);

    releaseFirst();
    const results = await Promise.all([first, second]);
    expect(calls).toEqual(["message-1", "message-2"]);
    expect(results.map((result) => result.acceptedAs)).toEqual(["start", "start"]);
    expect(results.map((result) => result.status)).toEqual(["completed", "completed"]);
  });

  it.each([
    {
      activeBehavior: "steer" as const,
      expected: "steering",
      expectedStatus: "completed",
      expectedTurnId: "active-turn",
      nextState: { mode: "active", turnId: "active-turn" } satisfies ThreadCommandState,
      steerCalls: 1,
    },
    {
      activeBehavior: "queue" as const,
      expected: "queued",
      expectedStatus: "queued",
      expectedTurnId: undefined,
      nextState: { mode: "active", turnId: "active-turn" } satisfies ThreadCommandState,
      steerCalls: 0,
    },
    {
      activeBehavior: "steer" as const,
      expected: "read_only",
      expectedStatus: "read_only",
      expectedTurnId: undefined,
      nextState: {
        mode: "read_only",
        reason: "Desktop canary required",
      } satisfies ThreadCommandState,
      steerCalls: 0,
    },
  ])(
    "reclassifies a raced start as $expected without retrying start",
    async ({ activeBehavior, expected, expectedStatus, expectedTurnId, nextState, steerCalls }) => {
      const { store } = await createTemporaryStore();
      const states: ThreadCommandState[] = [{ mode: "idle" }, nextState];
      const inspectThread = vi.fn<ThreadCommandAdapter["inspectThread"]>(
        async () => states.shift() ?? nextState,
      );
      const startTurn = vi.fn<ThreadCommandAdapter["startTurn"]>(async () => ({
        kind: "state_changed",
      }));
      const steerTurn = vi.fn<ThreadCommandAdapter["steerTurn"]>(async (context) => ({
        kind: "steered",
        result: { expectedTurnId: context.expectedTurnId },
      }));
      const adapter: ThreadCommandAdapter = {
        inspectThread,
        startTurn,
        steerTurn,
      };
      const sequencer = createThreadCommandSequencer({ adapter, store });

      const result = await sequencer.acceptCommand({
        ...command("raced-message"),
        activeBehavior,
      });

      expect(result.acceptedAs).toBe(expected);
      expect(result.status).toBe(expectedStatus);
      expect(startTurn).toHaveBeenCalledTimes(1);
      expect(steerTurn).toHaveBeenCalledTimes(steerCalls);
      expect(steerTurn.mock.calls[0]?.[0].expectedTurnId).toBe(expectedTurnId);
    },
  );

  it("returns the original durable acceptance for client retries", async () => {
    const { store } = await createTemporaryStore();
    const adapter = idleAdapter();
    const sequencer = createThreadCommandSequencer({ adapter, store });
    const request = command("idempotent-message");

    const first = await sequencer.acceptCommand(request);
    const retry = await sequencer.acceptCommand({ ...request, payload: { text: "changed retry" } });

    expect(first.idempotent).toBe(false);
    expect(retry).toEqual({ ...first, idempotent: true });
    expect(adapter.startTurn).toHaveBeenCalledTimes(1);
  });

  it("rejects reuse of a client message id across different threads", async () => {
    const { store } = await createTemporaryStore();
    const sequencer = createThreadCommandSequencer({ adapter: idleAdapter(), store });
    await sequencer.acceptCommand(command("shared-message-id"));

    await expect(
      sequencer.acceptCommand({
        ...command("shared-message-id"),
        threadId: "thread-2",
      }),
    ).rejects.toThrow("already bound to thread thread-1");
  });

  it("claims and recovers durable queue entries across sequencer instances", async () => {
    const { path, store } = await createTemporaryStore();
    const activeAdapter = adapterWithState({ mode: "active", turnId: "turn-active" });
    const firstProcess = createThreadCommandSequencer({ adapter: activeAdapter, store });
    const accepted = await Promise.all([
      firstProcess.acceptCommand(command("complete-message")),
      firstProcess.acceptCommand(command("fail-message")),
      firstProcess.acceptCommand(command("cancel-message")),
    ]);
    expect(accepted.map((input) => input.status)).toEqual(["queued", "queued", "queued"]);

    const claimedBeforeRestart = await firstProcess.claimNextQueuedInput("thread-1", 100);
    expect(claimedBeforeRestart?.clientUserMessageId).toBe("complete-message");
    expect(claimedBeforeRestart?.status).toBe("claimed");

    const reopenedStore = await createRelayStateStore(path);
    const secondProcess = createThreadCommandSequencer({
      adapter: activeAdapter,
      store: reopenedStore,
    });
    expect(await secondProcess.listRecoverableQueuedInputs("thread-1")).toEqual(
      expect.arrayContaining([expect.objectContaining({ inputId: claimedBeforeRestart?.inputId })]),
    );
    expect(
      (await secondProcess.recoverQueuedInput(claimedBeforeRestart!.inputId, 200))?.status,
    ).toBe("queued");

    const claimedForCompletion = await secondProcess.claimNextQueuedInput("thread-1", 300);
    expect(claimedForCompletion?.inputId).toBe(claimedBeforeRestart?.inputId);
    expect(
      await secondProcess.completeQueuedInput(
        claimedForCompletion!.inputId,
        { turnId: "turn-completed" },
        400,
      ),
    ).toMatchObject({ result: { turnId: "turn-completed" }, status: "completed" });

    const claimedForFailure = await secondProcess.claimNextQueuedInput("thread-1", 500);
    expect(
      (await secondProcess.failQueuedInput(claimedForFailure!.inputId, "boom", 600))?.status,
    ).toBe("failed");
    expect((await secondProcess.recoverQueuedInput(claimedForFailure!.inputId, 700))?.status).toBe(
      "queued",
    );

    const cancelInput = accepted.find((input) => input.clientUserMessageId === "cancel-message")!;
    expect((await secondProcess.cancelQueuedInput(cancelInput.inputId, 800))?.status).toBe(
      "cancelled",
    );
  });

  it("starts the oldest durable input only after the thread becomes idle", async () => {
    const { store } = await createTemporaryStore();
    let state: ThreadCommandState = { mode: "active", turnId: "turn-active" };
    const adapter = adapterWithState(state);
    adapter.inspectThread = vi.fn<ThreadCommandAdapter["inspectThread"]>(async () => state);
    const sequencer = createThreadCommandSequencer({ adapter, store });
    await sequencer.acceptCommand(command("queued-message"));

    expect(await sequencer.startNextQueuedInput("thread-1")).toBeUndefined();
    state = { mode: "idle" };
    const started = await sequencer.startNextQueuedInput("thread-1");

    expect(started).toMatchObject({
      acceptedAs: "start",
      clientUserMessageId: "queued-message",
      status: "completed",
      turnId: "unexpected",
    });
    expect(adapter.startTurn).toHaveBeenCalledTimes(1);
  });

  it("keeps a queued input recoverable until startTurn succeeds", async () => {
    const { store } = await createTemporaryStore();
    let state: ThreadCommandState = { mode: "active", turnId: "turn-active" };
    const adapter = adapterWithState(state);
    adapter.inspectThread = vi.fn<ThreadCommandAdapter["inspectThread"]>(async () => state);
    adapter.startTurn = vi.fn<ThreadCommandAdapter["startTurn"]>(async (context) => {
      await expect(store.getQueuedInput(context.inputId)).resolves.toMatchObject({
        acceptedAs: "queued",
        status: "processing",
      });
      throw new Error("daemon reset during start");
    });
    const sequencer = createThreadCommandSequencer({ adapter, store });
    await sequencer.acceptCommand(command("recover-start-message"));

    state = { mode: "idle" };
    const failed = await sequencer.startNextQueuedInput("thread-1");

    expect(failed).toMatchObject({
      acceptedAs: "queued",
      error: "daemon reset during start",
      status: "failed",
    });
    await expect(sequencer.listRecoverableQueuedInputs("thread-1")).resolves.toEqual([
      expect.objectContaining({ clientUserMessageId: "recover-start-message" }),
    ]);
  });

  it("expires the oldest queued input when the runtime becomes read-only", async () => {
    const { store } = await createTemporaryStore();
    let state: ThreadCommandState = { mode: "active", turnId: "turn-active" };
    const adapter = adapterWithState(state);
    adapter.inspectThread = vi.fn<ThreadCommandAdapter["inspectThread"]>(async () => state);
    const sequencer = createThreadCommandSequencer({ adapter, store });
    await sequencer.acceptCommand(command("read-only-after-queue"));

    state = { mode: "read_only", reason: "Desktop Canary changed" };
    const readOnly = await sequencer.startNextQueuedInput("thread-1");

    expect(readOnly).toMatchObject({
      acceptedAs: "read_only",
      result: { reason: "Desktop Canary changed" },
      status: "read_only",
    });
    expect(adapter.startTurn).not.toHaveBeenCalled();
  });

  it("promotes a durable queued input to steering through the same sequencer", async () => {
    const { store } = await createTemporaryStore();
    const adapter = adapterWithState({ mode: "active", turnId: "turn-active" });
    const sequencer = createThreadCommandSequencer({ adapter, store });
    const queued = await sequencer.acceptCommand(command("steer-message"));

    const steered = await sequencer.steerQueuedInput(queued.inputId);

    expect(steered).toMatchObject({
      acceptedAs: "steering",
      status: "completed",
      turnId: "turn-active",
    });
    expect(adapter.steerTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        clientUserMessageId: "steer-message",
        expectedTurnId: "turn-active",
      }),
    );
  });

  it("keeps a queued input recoverable until steerTurn succeeds", async () => {
    const { store } = await createTemporaryStore();
    const adapter = adapterWithState({ mode: "active", turnId: "turn-active" });
    adapter.steerTurn = vi.fn<ThreadCommandAdapter["steerTurn"]>(async (context) => {
      await expect(store.getQueuedInput(context.inputId)).resolves.toMatchObject({
        acceptedAs: "queued",
        status: "processing",
      });
      throw new Error("daemon reset during steer");
    });
    const sequencer = createThreadCommandSequencer({ adapter, store });
    const queued = await sequencer.acceptCommand(command("recover-steer-message"));

    const failed = await sequencer.steerQueuedInput(queued.inputId);

    expect(failed).toMatchObject({
      acceptedAs: "queued",
      error: "daemon reset during steer",
      status: "failed",
    });
    await expect(sequencer.listRecoverableQueuedInputs("thread-1")).resolves.toHaveLength(1);
  });
});

function command(clientUserMessageId: string) {
  return {
    clientUserMessageId,
    payload: { text: clientUserMessageId },
    runtimeId: "runtime-1",
    threadId: "thread-1",
  };
}

function idleAdapter(): ThreadCommandAdapter {
  return {
    inspectThread: vi.fn<ThreadCommandAdapter["inspectThread"]>(async () => ({ mode: "idle" })),
    startTurn: vi.fn<ThreadCommandAdapter["startTurn"]>(async (context) => ({
      kind: "started",
      turnId: `turn-${context.clientUserMessageId}`,
    })),
    steerTurn: vi.fn<ThreadCommandAdapter["steerTurn"]>(async () => ({ kind: "steered" })),
  };
}

function adapterWithState(state: ThreadCommandState): ThreadCommandAdapter {
  return {
    inspectThread: vi.fn<ThreadCommandAdapter["inspectThread"]>(async () => state),
    startTurn: vi.fn<ThreadCommandAdapter["startTurn"]>(async () => ({
      kind: "started",
      turnId: "unexpected",
    })),
    steerTurn: vi.fn<ThreadCommandAdapter["steerTurn"]>(async () => ({ kind: "steered" })),
  };
}

async function createTemporaryStore() {
  const directory = await mkdtemp(join(tmpdir(), "agent-relay-command-sequencer-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "relay-state.db");
  return { path, store: await createRelayStateStore(path) };
}
