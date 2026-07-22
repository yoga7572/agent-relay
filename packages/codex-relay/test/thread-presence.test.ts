import { describe, expect, it } from "vitest";

import { createThreadPresenceStore, threadPresenceTtlMs } from "../src/thread-presence.js";

describe("thread presence store", () => {
  it("tracks client heartbeats and monotonic confirmed sequences", () => {
    let now = 1_000;
    const presence = createThreadPresenceStore({ now: () => now });

    expect(
      presence.upsert({
        clientId: "phone-a",
        evidence: "client_heartbeat",
        lastConfirmedSeq: 20,
        state: "viewing",
        threadId: "thread-a",
      }),
    ).toEqual({
      clientId: "phone-a",
      evidence: "client_heartbeat",
      expiresAtMs: 91_000,
      lastConfirmedSeq: 20,
      lastHeartbeatAtMs: 1_000,
      state: "viewing",
      threadId: "thread-a",
    });

    now = 5_000;
    presence.upsert({
      clientId: "phone-a",
      evidence: "client_heartbeat",
      lastConfirmedSeq: 18,
      state: "composing",
      threadId: "thread-a",
    });

    expect(presence.list("thread-a")).toEqual([
      expect.objectContaining({
        expiresAtMs: 95_000,
        lastConfirmedSeq: 20,
        lastHeartbeatAtMs: 5_000,
        state: "composing",
      }),
    ]);
  });

  it("keeps three heartbeat intervals and refreshes TTL on heartbeat", () => {
    let now = 0;
    const presence = createThreadPresenceStore({ now: () => now });
    presence.upsert({
      clientId: "phone-a",
      evidence: "client_heartbeat",
      state: "background",
      threadId: "thread-a",
    });

    now = threadPresenceTtlMs - 1;
    expect(presence.list("thread-a")).toHaveLength(1);
    presence.upsert({
      clientId: "phone-a",
      evidence: "client_heartbeat",
      state: "background",
      threadId: "thread-a",
    });

    now += threadPresenceTtlMs - 1;
    expect(presence.sweep()).toBe(0);
    now += 1;
    expect(presence.sweep()).toBe(1);
    expect(presence.list("thread-a")).toEqual([]);
  });

  it("isolates records by thread and client and removes one record", () => {
    const presence = createThreadPresenceStore({ now: () => 1_000 });
    for (const [threadId, clientId] of [
      ["thread-a", "phone-a"],
      ["thread-a", "phone-b"],
      ["thread-b", "phone-a"],
    ] as const) {
      presence.upsert({
        clientId,
        evidence: "client_heartbeat",
        state: "viewing",
        threadId,
      });
    }

    expect(presence.remove("thread-a", "phone-a")).toBe(true);
    expect(presence.remove("thread-a", "phone-a")).toBe(false);
    expect(presence.list("thread-a").map((item) => item.clientId)).toEqual(["phone-b"]);
    expect(presence.list("thread-b").map((item) => item.clientId)).toEqual(["phone-a"]);
  });

  it("records Mac runtime connectivity without inventing UI presence", () => {
    const presence = createThreadPresenceStore({ now: () => 10_000 });

    expect(
      presence.upsert({
        clientId: "mac-runtime",
        evidence: "runtime_connected",
        threadId: "thread-a",
      }),
    ).toEqual({
      clientId: "mac-runtime",
      evidence: "runtime_connected",
      expiresAtMs: 100_000,
      lastHeartbeatAtMs: 10_000,
      threadId: "thread-a",
    });

    expect(() =>
      presence.upsert({
        clientId: "mac-runtime",
        evidence: "runtime_connected",
        state: "viewing",
        threadId: "thread-a",
      } as never),
    ).toThrow("cannot claim UI state");
    expect(presence.list("thread-a")[0]).not.toHaveProperty("state");
    expect(presence.list("thread-a")[0]).not.toHaveProperty("lastConfirmedSeq");
  });

  it("does not let an existing runtime record become asserted viewing presence", () => {
    const presence = createThreadPresenceStore({ now: () => 1_000 });
    presence.upsert({
      clientId: "mac-runtime",
      evidence: "runtime_connected",
      threadId: "thread-a",
    });

    expect(() =>
      presence.upsert({
        clientId: "mac-runtime",
        evidence: "client_heartbeat",
        state: "viewing",
        threadId: "thread-a",
      }),
    ).toThrow("cannot change its evidence type");
  });
});
