import type { ThreadSummary } from "../src/api-schema.js";
import { describe, expect, it } from "vitest";

import { threadLiveSyncPresentation } from "../../../apps/mobile/src/lib/thread-live-sync.js";

describe("mobile thread live-sync presentation", () => {
  it.each([
    ["live", "Live", "allow"],
    ["read_only", "Read-only", "block"],
    ["reconnecting", "Reconnecting", "block"],
    ["degraded", "Degraded", "block"],
  ] as const)("maps %s to its label and send action", (liveSyncStatus, label, sendAction) => {
    expect(threadLiveSyncPresentation(thread({ liveSyncStatus }))).toMatchObject({
      label,
      sendAction,
    });
  });

  it("uses the server-provided reason when sending is unsafe", () => {
    expect(
      threadLiveSyncPresentation(
        thread({ degradedReason: "Shared runtime disconnected.", liveSyncStatus: "degraded" }),
      ),
    ).toMatchObject({
      blockReason: "Shared runtime disconnected.",
      label: "Degraded",
      sendAction: "block",
    });
  });

  it("derives safe fallback states from the runtime mode", () => {
    expect(
      threadLiveSyncPresentation(thread({ syncRuntimeMode: "desktop_private" })),
    ).toMatchObject({
      label: "Read-only",
      sendAction: "block",
    });
    expect(threadLiveSyncPresentation(thread({ syncRuntimeMode: "degraded" }))).toMatchObject({
      label: "Degraded",
      sendAction: "block",
    });
    expect(
      threadLiveSyncPresentation(
        thread({ runtimeOwner: "desktop", syncRuntimeMode: "shared_live" }),
      ),
    ).toMatchObject({ label: "Live", sendAction: "allow" });
  });

  it("marks relay-private tasks without blocking their Relay turn", () => {
    expect(threadLiveSyncPresentation(thread({ syncRuntimeMode: "relay_private" }))).toEqual({
      desktopNotice: "Relay-private task: updates here are not synced live with Codex Desktop.",
      label: "Live",
      sendAction: "allow",
    });
  });

  it("blocks an existing task until its sync metadata is loaded", () => {
    expect(threadLiveSyncPresentation(undefined, true)).toMatchObject({
      label: "Reconnecting",
      sendAction: "block",
    });
    expect(threadLiveSyncPresentation(undefined, false)).toEqual({
      label: "Live",
      sendAction: "allow",
      desktopNotice: undefined,
    });
  });
});

function thread(overrides: Partial<ThreadSummary>): ThreadSummary {
  const now = new Date().toISOString();
  return {
    createdAt: now,
    id: "thread-sync",
    messageCount: 0,
    state: "idle",
    title: "Sync",
    updatedAt: now,
    ...overrides,
  };
}
