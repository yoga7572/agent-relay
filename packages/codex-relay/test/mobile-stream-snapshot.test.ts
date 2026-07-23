import { describe, expect, it, vi } from "vitest";

import {
  eventsAfterThreadSnapshot,
  mobileThreadStreamMode,
  nextThreadSyncSnapshotBufferSize,
  passiveThreadStreamReconnectDelayMs,
  startPassiveThreadStreamReconnect,
  startThreadSyncBarrierWatchdog,
  startThreadSyncProtocolRetry,
  threadSyncBarrierTimeoutMs,
  threadSyncEventBeforeAttachmentError,
  threadSyncProtocolRetryDelayMs,
  threadSyncRecoveryAfterFailure,
  threadSyncSnapshotBufferByteLimit,
} from "../../../apps/mobile/src/lib/thread-run-stream.js";
import { mergeThreadStreamDelta } from "../../../apps/mobile/src/lib/thread-stream-delta.js";

describe("mobile stream snapshot reconciliation", () => {
  it("streams running Codex Desktop tasks regardless of their origin metadata", () => {
    const sharedDesktopThread = {
      createdAt: "2026-07-23T00:00:00.000Z",
      id: "desktop-thread",
      liveSyncStatus: "live" as const,
      messageCount: 1,
      runtimeOwner: "shared" as const,
      source: "vscode",
      state: "running" as const,
      title: "Desktop task",
      updatedAt: "2026-07-23T00:00:00.000Z",
    };
    expect(mobileThreadStreamMode(sharedDesktopThread, { listSource: "app-server" })).toBe("run");
    expect(
      mobileThreadStreamMode(
        { ...sharedDesktopThread, id: "cli-thread", source: "cli" },
        { listSource: "app-server" },
      ),
    ).toBe("run");
    expect(mobileThreadStreamMode(sharedDesktopThread, { listSource: "memory" })).toBeUndefined();
    expect(
      mobileThreadStreamMode(
        { ...sharedDesktopThread, state: "completed" },
        { listSource: "app-server" },
      ),
    ).toBe("mirror");
    expect(
      mobileThreadStreamMode(
        {
          createdAt: "2026-07-23T00:00:00.000Z",
          id: "private-desktop-thread",
          liveSyncStatus: "read_only",
          messageCount: 1,
          runtimeOwner: "desktop",
          source: "vscode",
          state: "running",
          title: "Private Desktop task",
          updatedAt: "2026-07-23T00:00:00.000Z",
        },
        { listSource: "app-server" },
      ),
    ).toBeUndefined();
  });

  it("times out a missing attachment barrier and allows cancellation", () => {
    let scheduled: (() => void) | undefined;
    const cancelTimeout = vi.fn<(handle: unknown) => void>();
    const onTimeout = vi.fn<() => void>();
    const clear = startThreadSyncBarrierWatchdog(onTimeout, {
      cancelTimeout,
      scheduleTimeout(callback, timeoutMs) {
        expect(timeoutMs).toBe(threadSyncBarrierTimeoutMs);
        scheduled = callback;
        return "barrier-timer";
      },
    });

    clear();
    scheduled?.();
    expect(cancelTimeout).toHaveBeenCalledWith("barrier-timer");
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it("backs off repeated protocol failures without permanently pausing recovery", () => {
    expect(threadSyncRecoveryAfterFailure(0, "protocol")).toEqual({
      protocolFailures: 1,
      retry: "immediate",
    });
    expect(threadSyncRecoveryAfterFailure(1, "transport")).toEqual({
      protocolFailures: 0,
      retry: "immediate",
    });
    expect(threadSyncRecoveryAfterFailure(1, "protocol")).toEqual({
      protocolFailures: 0,
      retry: "delayed",
    });

    let scheduled: (() => void) | undefined;
    const onRetry = vi.fn<() => void>();
    startThreadSyncProtocolRetry(onRetry, {
      scheduleTimeout(callback, timeoutMs) {
        expect(timeoutMs).toBe(threadSyncProtocolRetryDelayMs);
        scheduled = callback;
        return "protocol-retry-timer";
      },
    });
    scheduled?.();
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("backs off passive stream reconnects and allows stale retries to be cancelled", () => {
    let scheduled: (() => void) | undefined;
    const cancelTimeout = vi.fn<(handle: unknown) => void>();
    const onReconnect = vi.fn<() => void>();
    startPassiveThreadStreamReconnect(onReconnect, {
      cancelTimeout,
      scheduleTimeout(callback, timeoutMs) {
        expect(timeoutMs).toBe(passiveThreadStreamReconnectDelayMs);
        scheduled = callback;
        return "passive-reconnect-timer";
      },
    });
    scheduled?.();
    expect(onReconnect).toHaveBeenCalledOnce();

    const clear = startPassiveThreadStreamReconnect(onReconnect, {
      cancelTimeout,
      scheduleTimeout(callback) {
        scheduled = callback;
        return "stale-passive-reconnect-timer";
      },
    });
    clear();
    scheduled?.();
    expect(cancelTimeout).toHaveBeenCalledWith("stale-passive-reconnect-timer");
    expect(onReconnect).toHaveBeenCalledOnce();
  });

  it("rejects overflow errors before the attachment barrier", () => {
    expect(
      threadSyncEventBeforeAttachmentError({
        error: { code: "event_replay_gap", message: "Projector overflowed." },
        type: "thread.error",
      }),
    ).toBe("Projector overflowed.");
    expect(
      threadSyncEventBeforeAttachmentError({
        barrierSeq: 1,
        runtimeId: "runtime-1",
        threadId: "thread-1",
        type: "thread.sync.attached",
      }),
    ).toBeUndefined();
  });

  it("caps snapshot buffering by UTF-8 bytes", () => {
    const entry = bufferedDelta(13, "😀");
    const measured = nextThreadSyncSnapshotBufferSize(0, entry);
    expect(measured.eventBytes).toBeGreaterThan(JSON.stringify(entry).length);
    expect(
      nextThreadSyncSnapshotBufferSize(
        threadSyncSnapshotBufferByteLimit - measured.eventBytes,
        entry,
      ).accepted,
    ).toBe(true);
    expect(
      nextThreadSyncSnapshotBufferSize(
        threadSyncSnapshotBufferByteLimit - measured.eventBytes + 1,
        entry,
      ).accepted,
    ).toBe(false);
  });

  it("sorts buffered events and drops events covered by the snapshot", () => {
    const result = eventsAfterThreadSnapshot(
      [bufferedDelta(13, "later"), bufferedDelta(11, "covered"), bufferedDelta(12, "next")],
      { barrierSeq: 10, runtimeId: "runtime-1", snapshotSeq: 11 },
    );

    expect(result).toMatchObject({ ok: true });
    const events = result.ok ? result.events : [];
    expect(events.map((entry) => entry.seq)).toEqual([12, 13]);
  });

  it("rejects stale snapshots and mismatched buffered runtimes", () => {
    expect(
      eventsAfterThreadSnapshot([], {
        barrierSeq: 12,
        runtimeId: "runtime-1",
        snapshotSeq: 11,
      }),
    ).toMatchObject({ ok: false });
    expect(
      eventsAfterThreadSnapshot([{ ...bufferedDelta(13, "wrong"), runtimeId: "runtime-2" }], {
        barrierSeq: 12,
        runtimeId: "runtime-1",
        snapshotSeq: 12,
      }),
    ).toMatchObject({ ok: false });
  });
});

describe("mobile offset delta merging", () => {
  it("ignores fully covered content and appends only a partially covered suffix", () => {
    expect(mergeThreadStreamDelta("Hello", "Hello", 0)).toEqual({
      content: "Hello",
      status: "covered",
    });
    expect(mergeThreadStreamDelta("Hello", "Hello world", 0)).toEqual({
      content: "Hello world",
      status: "applied",
    });
  });

  it("uses JavaScript UTF-16 offsets and rejects gaps or conflicting overlap", () => {
    expect("A😀".length).toBe(3);
    expect(mergeThreadStreamDelta("A😀", "!", 3)).toEqual({
      content: "A😀!",
      status: "applied",
    });
    expect(mergeThreadStreamDelta("Hello", "!", 6)).toEqual({
      reason: "gap",
      status: "conflict",
    });
    expect(mergeThreadStreamDelta("Hello", "x", 1)).toEqual({
      reason: "overlap-conflict",
      status: "conflict",
    });
  });
});

function bufferedDelta(seq: number, delta: string) {
  return {
    event: {
      delta,
      messageId: "assistant-1",
      offset: 0,
      threadId: "thread-1",
      type: "thread.message.delta" as const,
    },
    eventId: `event-${seq}`,
    runtimeId: "runtime-1",
    seq,
  };
}
