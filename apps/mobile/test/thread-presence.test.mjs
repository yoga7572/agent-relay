import {
  createThreadPresenceHeartbeat,
  parseThreadPresenceResponse,
  threadPresenceHeartbeatIntervalMs,
} from "../src/lib/thread-presence.ts";

describe("mobile thread presence heartbeat", () => {
  it("sends immediately and repeats every 30 seconds with the latest cursor and state", async () => {
    let scheduled;
    let current = presence("viewing", 4);
    const send = vi.fn(async () => undefined);
    const heartbeat = createThreadPresenceHeartbeat({
      cancelInterval: vi.fn(),
      readPresence: () => current,
      scheduleInterval(callback, intervalMs) {
        scheduled = callback;
        expect(intervalMs).toBe(threadPresenceHeartbeatIntervalMs);
        return "timer";
      },
      send,
    });

    await heartbeat.start();
    expect(send).toHaveBeenLastCalledWith(presence("viewing", 4));

    current = presence("composing", 8);
    scheduled();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send).toHaveBeenLastCalledWith(presence("composing", 8));
  });

  it("stops the timer and swallows optional heartbeat failures", async () => {
    const cancelInterval = vi.fn();
    const onError = vi.fn();
    const heartbeat = createThreadPresenceHeartbeat({
      cancelInterval,
      onError,
      readPresence: () => presence("background"),
      scheduleInterval: () => "timer",
      send: async () => {
        throw new Error("offline");
      },
    });

    await heartbeat.start();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "offline" }));
    heartbeat.stop();
    expect(cancelInterval).toHaveBeenCalledWith("timer");
    await heartbeat.pulse();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("parses client and runtime evidence without inventing UI state", () => {
    expect(
      parseThreadPresenceResponse({
        presence: [
          {
            ...presence("viewing", 12),
            evidence: "client_heartbeat",
            expiresAtMs: 40_000,
            lastHeartbeatAtMs: 10_000,
          },
          {
            clientId: "codex-app",
            evidence: "runtime_connected",
            expiresAtMs: 40_000,
            lastHeartbeatAtMs: 10_000,
            threadId: "thread-a",
          },
        ],
        selfClientId: "mobile-a",
      }).presence,
    ).toHaveLength(2);
    expect(
      parseThreadPresenceResponse({ presence: [], selfClientId: "mobile-a" }).selfClientId,
    ).toBe("mobile-a");
  });
});

function presence(state, lastConfirmedSeq) {
  return {
    clientId: "mobile-a",
    ...(lastConfirmedSeq === undefined ? {} : { lastConfirmedSeq }),
    state,
    threadId: "thread-a",
  };
}
