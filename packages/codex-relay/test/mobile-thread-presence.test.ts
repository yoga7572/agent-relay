import type { ThreadSummary } from "../src/api-schema.js";
import { describe, expect, it } from "vitest";

import { concurrentTurnMessage } from "../../../apps/mobile/src/lib/thread-presence.js";

function thread(
  state: ThreadSummary["state"],
  activeTurnOrigin?: ThreadSummary["activeTurnOrigin"],
): ThreadSummary {
  const now = new Date().toISOString();
  return {
    id: "thread-presence",
    title: "Presence",
    createdAt: now,
    updatedAt: now,
    state,
    activeTurnOrigin,
    messageCount: 0,
  };
}

describe("concurrent turn presence", () => {
  it("warns for an active turn owned by another client", () => {
    const message = concurrentTurnMessage(thread("running", "external"));

    expect(message).toContain("Live output is mirrored here");
    expect(message).toContain("new input is queued");
    expect(message).toContain("Codex App window may need to reopen");
  });

  it("does not warn for this relay or a terminal thread", () => {
    expect(concurrentTurnMessage(thread("running", "relay"))).toBeUndefined();
    expect(concurrentTurnMessage(thread("completed", "external"))).toBeUndefined();
  });
});
