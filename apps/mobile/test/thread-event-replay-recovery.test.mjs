import {
  handleThreadRunStreamEvent,
  recoverThreadEventReplayGap,
} from "../src/lib/thread-run-stream.ts";

describe("mobile event replay recovery", () => {
  it("intercepts event_replay_gap without applying it as a terminal thread failure", () => {
    const applyEvent = vi.fn();
    const onReplayGap = vi.fn();
    const onTerminal = vi.fn();

    handleThreadRunStreamEvent(replayGapEvent(), {
      applyEvent,
      fallbackThreadId: "thread-1",
      onReplayGap,
      onTerminal,
    });

    expect(onReplayGap).toHaveBeenCalledWith("thread-1", "Snapshot refresh required.");
    expect(applyEvent).not.toHaveBeenCalled();
    expect(onTerminal).not.toHaveBeenCalled();
  });

  it("resets the stale cursor, fetches a snapshot, reseeds it, then reconnects", async () => {
    const steps = [];

    await expect(
      recoverThreadEventReplayGap({
        async fetchSnapshotAndReseed() {
          steps.push("fetch-and-reseed");
          return "running";
        },
        isActiveThread: () => true,
        reconnect() {
          steps.push("reconnect");
        },
        resetCursor() {
          steps.push("reset-cursor");
        },
      }),
    ).resolves.toBe("reconnected");
    expect(steps).toEqual(["reset-cursor", "fetch-and-reseed", "reconnect"]);
  });

  it("refreshes an idle snapshot without attaching another live stream", async () => {
    const reconnect = vi.fn();

    await expect(
      recoverThreadEventReplayGap({
        fetchSnapshotAndReseed: async () => "idle",
        isActiveThread: () => true,
        reconnect,
        resetCursor: vi.fn(),
      }),
    ).resolves.toBe("snapshot_refreshed");
    expect(reconnect).not.toHaveBeenCalled();
  });
});

function replayGapEvent() {
  return {
    type: "thread.error",
    error: {
      code: "event_replay_gap",
      message: "Snapshot refresh required.",
    },
  };
}
