import { describe, expect, it } from "vitest";

import { createThreadStreamCursorStore } from "../../../apps/mobile/src/lib/thread-stream-cursor.js";

describe("mobile thread stream cursor", () => {
  it("seeds from a snapshot and accepts a newer sequence", () => {
    const cursor = createThreadStreamCursorStore();

    expect(cursor.seed({ runtimeId: "runtime-a", snapshotSeq: 10, threadId: "thread-a" })).toEqual({
      lastSeq: 10,
      runtimeId: "runtime-a",
      snapshotSeq: 10,
      threadId: "thread-a",
    });
    expect(
      cursor.commit({ eventId: "event-11", runtimeId: "runtime-a", seq: 11, threadId: "thread-a" }),
    ).toEqual({ apply: true, lastSeq: 11, reason: "accepted" });
    expect(
      cursor.commit({
        eventId: "event-11-copy",
        runtimeId: "runtime-a",
        seq: 11,
        threadId: "thread-a",
      }),
    ).toEqual({ apply: false, lastSeq: 11, reason: "duplicate-sequence" });
  });

  it("does not advance until a successfully reduced event is committed", () => {
    const cursor = createThreadStreamCursorStore();
    cursor.seed({ runtimeId: "runtime-a", snapshotSeq: 10, threadId: "thread-a" });
    const event = {
      eventId: "event-11",
      runtimeId: "runtime-a",
      seq: 11,
      threadId: "thread-a",
    };

    expect(cursor.decide(event)).toEqual({ apply: true, lastSeq: 11, reason: "accepted" });
    expect(cursor.get("thread-a")?.lastSeq).toBe(10);
    expect(cursor.commit(event)).toEqual({ apply: true, lastSeq: 11, reason: "accepted" });
    expect(cursor.get("thread-a")?.lastSeq).toBe(11);
  });

  it("deduplicates event ids even when an event has no sequence", () => {
    const cursor = createThreadStreamCursorStore();
    cursor.seed({ runtimeId: "runtime-a", snapshotSeq: 3, threadId: "thread-a" });

    expect(
      cursor.commit({ eventId: "presence-1", runtimeId: "runtime-a", threadId: "thread-a" }),
    ).toEqual({ apply: true, lastSeq: 3, reason: "accepted" });
    expect(
      cursor.commit({ eventId: "presence-1", runtimeId: "runtime-a", threadId: "thread-a" }),
    ).toEqual({ apply: false, lastSeq: 3, reason: "duplicate-event" });

    expect(
      cursor.commit({
        eventId: "presence-1",
        runtimeId: "runtime-a",
        seq: 4,
        threadId: "thread-a",
      }),
    ).toEqual({ apply: false, lastSeq: 3, reason: "duplicate-event" });
    expect(
      cursor.commit({ eventId: "event-5", runtimeId: "runtime-a", seq: 5, threadId: "thread-a" }),
    ).toEqual({ apply: true, lastSeq: 5, reason: "accepted" });
  });

  it("accepts globally increasing sequences that skip events from other threads", () => {
    const cursor = createThreadStreamCursorStore();
    cursor.seed({ runtimeId: "runtime-a", snapshotSeq: 20, threadId: "thread-a" });

    expect(
      cursor.commit({ eventId: "event-23", runtimeId: "runtime-a", seq: 23, threadId: "thread-a" }),
    ).toEqual({ apply: true, lastSeq: 23, reason: "accepted" });
    expect(
      cursor.commit({ eventId: "event-21", runtimeId: "runtime-a", seq: 21, threadId: "thread-a" }),
    ).toEqual({ apply: false, lastSeq: 23, reason: "duplicate-sequence" });
  });

  it("does not regress when a same-runtime snapshot is older", () => {
    const cursor = createThreadStreamCursorStore();
    cursor.seed({ runtimeId: "runtime-a", snapshotSeq: 8, threadId: "thread-a" });
    cursor.commit({ runtimeId: "runtime-a", seq: 9, threadId: "thread-a" });

    expect(cursor.seed({ runtimeId: "runtime-a", snapshotSeq: 4, threadId: "thread-a" })).toEqual({
      lastSeq: 9,
      runtimeId: "runtime-a",
      snapshotSeq: 8,
      threadId: "thread-a",
    });
  });

  it("resets safely from an authoritative snapshot when the runtime changes", () => {
    const cursor = createThreadStreamCursorStore();
    cursor.seed({ runtimeId: "runtime-old", snapshotSeq: 40, threadId: "thread-a" });
    cursor.commit({
      eventId: "reused-id",
      runtimeId: "runtime-old",
      seq: 41,
      threadId: "thread-a",
    });

    expect(cursor.seed({ runtimeId: "runtime-new", snapshotSeq: 0, threadId: "thread-a" })).toEqual(
      {
        lastSeq: 0,
        runtimeId: "runtime-new",
        snapshotSeq: 0,
        threadId: "thread-a",
      },
    );
    expect(
      cursor.commit({
        eventId: "reused-id",
        runtimeId: "runtime-new",
        seq: 1,
        threadId: "thread-a",
      }),
    ).toEqual({ apply: true, lastSeq: 1, reason: "accepted" });

    expect(
      cursor.commit({
        eventId: "late-old",
        runtimeId: "runtime-old",
        seq: 42,
        threadId: "thread-a",
      }),
    ).toEqual({ apply: false, lastSeq: 1, reason: "runtime-mismatch" });
    expect(
      cursor.commit({ eventId: "event-2", runtimeId: "runtime-new", seq: 2, threadId: "thread-a" }),
    ).toEqual({ apply: true, lastSeq: 2, reason: "accepted" });
  });

  it("keeps cursors isolated by thread and requires a seed", () => {
    const cursor = createThreadStreamCursorStore();
    cursor.seed({ runtimeId: "runtime-a", snapshotSeq: 2, threadId: "thread-a" });
    cursor.seed({ runtimeId: "runtime-a", snapshotSeq: 7, threadId: "thread-b" });

    expect(cursor.commit({ runtimeId: "runtime-a", seq: 3, threadId: "thread-a" }).apply).toBe(
      true,
    );
    expect(cursor.get("thread-b")?.lastSeq).toBe(7);
    expect(cursor.commit({ runtimeId: "runtime-a", seq: 1, threadId: "thread-c" })).toEqual({
      apply: false,
      reason: "unseeded",
    });
  });
});
