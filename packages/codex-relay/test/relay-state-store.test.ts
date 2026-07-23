import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createRelayStateStore, type RelayStateStoreOptions } from "../src/relay-state-store.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("relay state store", () => {
  it("appends events idempotently and replays filtered global sequences", async () => {
    const store = await createTemporaryStore();
    const first = await store.appendEvent({
      createdAt: 100,
      eventId: "event-1",
      originClientId: "phone-1",
      payload: { text: "hello" },
      runtimeId: "runtime-shared",
      threadId: "thread-1",
      turnId: "turn-1",
      type: "item/completed",
    });
    const duplicate = await store.appendEvent({
      createdAt: 999,
      eventId: "event-1",
      payload: { text: "must not overwrite" },
      runtimeId: "other-runtime",
      type: "different/type",
    });
    const second = await store.appendEvent({
      createdAt: 200,
      eventId: "event-2",
      itemId: "item-2",
      payload: ["delta"],
      runtimeId: "runtime-shared",
      threadId: "thread-2",
      type: "item/delta",
    });
    const third = await store.appendEvent({
      createdAt: 300,
      eventId: "event-3",
      payload: null,
      runtimeId: "runtime-relay",
      threadId: "thread-1",
      type: "turn/completed",
    });

    expect(duplicate).toEqual(first);
    expect([first.seq, second.seq, third.seq]).toEqual([1, 2, 3]);
    expect(await store.latestSeq()).toBe(3);
    expect(await store.eventReplayWindow()).toEqual({ earliestSeq: 1, latestSeq: 3 });
    expect(await store.listEventsAfter(first.seq, { runtimeId: "runtime-shared" })).toEqual([
      second,
    ]);
    expect(await store.listEventsAfter(0, { limit: 1, threadId: "thread-1" })).toEqual([first]);
    expect(await store.listEventsAfter(0, { throughSeq: second.seq })).toEqual([first, second]);

    const concurrent = await Promise.all(
      Array.from({ length: 8 }, () =>
        store.appendEvent({
          eventId: "event-concurrent",
          payload: { concurrent: true },
          runtimeId: "runtime-shared",
          type: "probe",
        }),
      ),
    );
    expect(new Set(concurrent.map((event) => event.seq))).toEqual(new Set([4]));
  });

  it("upserts one runtime owner per thread without replacing its creation time", async () => {
    const store = await createTemporaryStore();
    const original = await store.upsertThreadRuntimeOwner(
      { owner: "desktop", runtimeId: "desktop-private", threadId: "thread-1" },
      100,
    );
    const updated = await store.upsertThreadRuntimeOwner(
      { owner: "shared", runtimeId: "shared-runtime", threadId: "thread-1" },
      200,
    );

    expect(original).toEqual({
      createdAt: 100,
      owner: "desktop",
      runtimeId: "desktop-private",
      threadId: "thread-1",
      updatedAt: 100,
    });
    expect(updated).toEqual({
      createdAt: 100,
      owner: "shared",
      runtimeId: "shared-runtime",
      threadId: "thread-1",
      updatedAt: 200,
    });
    expect(await store.getThreadRuntimeOwner("thread-1")).toEqual(updated);
  });

  it("persists idempotent queued inputs and applies status changes with CAS", async () => {
    const store = await createTemporaryStore();
    const queued = await store.createQueuedInput({
      acceptedAs: "queued",
      clientUserMessageId: "message-1",
      createdAt: 100,
      inputId: "input-1",
      originClientId: "phone-1",
      payload: { text: "continue" },
      runtimeId: "runtime-1",
      status: "pending",
      threadId: "thread-1",
    });
    const duplicate = await store.createQueuedInput({
      acceptedAs: "start",
      clientUserMessageId: "message-1",
      inputId: "retry-input-id",
      payload: { text: "duplicate retry" },
      runtimeId: "runtime-1",
      status: "processing",
      threadId: "thread-1",
    });

    expect(duplicate).toEqual(queued);
    expect(await store.getQueuedInputByClientUserMessageId("message-1")).toEqual(queued);
    expect(
      await store.compareAndSetQueuedInputStatus(
        "input-1",
        "processing",
        { status: "completed" },
        150,
      ),
    ).toBeUndefined();

    const processing = await store.compareAndSetQueuedInputStatus(
      "input-1",
      ["pending", "failed"],
      { acceptedAs: "steering", status: "processing", turnId: "turn-1" },
      200,
    );
    expect(processing).toMatchObject({
      acceptedAs: "steering",
      status: "processing",
      turnId: "turn-1",
      updatedAt: 200,
    });

    const completed = await store.updateQueuedInput(
      "input-1",
      { error: null, result: { turnId: "turn-1" }, status: "completed" },
      300,
    );
    expect(completed).toMatchObject({
      error: undefined,
      result: { turnId: "turn-1" },
      status: "completed",
      updatedAt: 300,
    });
    expect(await store.listQueuedInputs({ statuses: ["completed"], threadId: "thread-1" })).toEqual(
      [completed],
    );
    expect(await store.deleteQueuedInput("input-1")).toBe(true);
    expect(await store.deleteQueuedInput("input-1")).toBe(false);
    expect(await store.getQueuedInput("input-1")).toBeUndefined();
  });

  it("keeps an ordered history of desktop canary results", async () => {
    const store = await createTemporaryStore();
    const failed = await store.recordDesktopCanary({
      appVersion: "1.0.0",
      canaryId: "canary-failed",
      codexHome: "/tmp/codex-home",
      createdAt: 100,
      daemonVersion: "0.1.0",
      failureReason: "desktop client absent",
      protocolFingerprint: "protocol-a",
      providerFingerprint: "provider-a",
      status: "failed",
    });
    const verified = await store.recordDesktopCanary({
      appBuild: "42",
      appVersion: "1.0.0",
      canaryId: "canary-verified",
      codexHome: "/tmp/codex-home",
      createdAt: 200,
      daemonVersion: "0.1.0",
      details: { capabilities: ["thread/read"] },
      protocolFingerprint: "protocol-a",
      providerFingerprint: "provider-a",
      status: "verified",
    });

    expect(await store.latestDesktopCanary()).toEqual(verified);
    expect(await store.latestDesktopCanary("failed")).toEqual(failed);
    expect(await store.listDesktopCanaries()).toEqual([verified, failed]);
    expect(
      await store.recordDesktopCanary({
        appVersion: "changed",
        canaryId: "canary-verified",
        codexHome: "/different",
        daemonVersion: "changed",
        protocolFingerprint: "changed",
        providerFingerprint: "changed",
        status: "invalidated",
      }),
    ).toEqual(verified);
  });

  it("prunes events by age and row cap while preserving the sequence high-water mark", async () => {
    const store = await createTemporaryStore();
    for (let index = 1; index <= 6; index += 1) {
      await store.appendEvent({
        createdAt: index <= 2 ? index * 100 : 9_000 + index,
        eventId: `event-${index}`,
        payload: { index },
        runtimeId: "runtime-1",
        type: "probe",
      });
    }

    const result = await store.pruneEvents({ maxAgeMs: 5_000, maxEvents: 3, now: 10_000 });

    expect(result).toEqual({ deleted: 3, latestSeq: 6, remaining: 3 });
    expect((await store.listEventsAfter(0)).map((event) => event.eventId)).toEqual([
      "event-4",
      "event-5",
      "event-6",
    ]);
    expect(await store.eventReplayWindow()).toEqual({ earliestSeq: 4, latestSeq: 6 });

    expect(await store.pruneEvents({ maxAgeMs: 0, maxEvents: 0, now: 20_000 })).toEqual({
      deleted: 3,
      latestSeq: 6,
      remaining: 0,
    });
    expect(await store.latestSeq()).toBe(6);
    expect(await store.eventReplayWindow()).toEqual({ latestSeq: 6 });
  });

  it("enforces event retention when the store opens and after new appends", async () => {
    const path = await createTemporaryStorePath();
    let currentTime = 10_000;
    const seedStore = await createRelayStateStore(path, {
      now: () => currentTime,
      runtimeEventMaxRows: 10,
      runtimeEventRetentionMs: 20_000,
    });
    for (const [index, createdAt] of [100, 6_000, 7_000, 8_000].entries()) {
      await seedStore.appendEvent({
        createdAt,
        eventId: `retained-${index + 1}`,
        payload: { index: index + 1 },
        runtimeId: "runtime-1",
        type: "probe",
      });
    }

    const store = await createRelayStateStore(path, {
      now: () => currentTime,
      runtimeEventMaxRows: 3,
      runtimeEventRetentionMs: 5_000,
    });
    expect((await store.listEventsAfter(0)).map((event) => event.eventId)).toEqual([
      "retained-2",
      "retained-3",
      "retained-4",
    ]);

    await store.appendEvent({
      createdAt: 10_000,
      eventId: "retained-5",
      payload: { index: 5 },
      runtimeId: "runtime-1",
      type: "probe",
    });

    expect((await store.listEventsAfter(0)).map((event) => event.eventId)).toEqual([
      "retained-4",
      "retained-5",
    ]);
    expect(await store.eventReplayWindow()).toEqual({ earliestSeq: 4, latestSeq: 5 });

    currentTime = 16_000;
    await store.appendEvent({
      eventId: "retained-6",
      payload: { index: 6 },
      runtimeId: "runtime-1",
      type: "probe",
    });
    expect((await store.listEventsAfter(0)).map((event) => event.eventId)).toEqual(["retained-6"]);

    await expect(
      store.appendEvent({
        createdAt: 10_000,
        eventId: "expired-explicit",
        payload: { index: 7 },
        runtimeId: "runtime-1",
        type: "probe",
      }),
    ).rejects.toThrow("predates retention cutoff 11000");
    expect((await store.listEventsAfter(0)).map((event) => event.eventId)).toEqual(["retained-6"]);
  });
});

async function createTemporaryStore(options?: RelayStateStoreOptions) {
  return createRelayStateStore(await createTemporaryStorePath(), {
    now: () => 10_000,
    ...options,
  });
}

async function createTemporaryStorePath() {
  const directory = await mkdtemp(join(tmpdir(), "agent-relay-state-"));
  temporaryDirectories.push(directory);
  return join(directory, "relay-state.db");
}
