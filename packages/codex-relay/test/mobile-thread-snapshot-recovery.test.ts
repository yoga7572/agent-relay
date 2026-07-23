import { describe, expect, it } from "vitest";

import {
  shouldBlockTimelineForSnapshot,
  updateThreadSnapshotError,
} from "../../../apps/mobile/src/lib/thread-snapshot-recovery.js";

describe("mobile thread snapshot recovery", () => {
  it("keeps existing timeline rows visible while a snapshot refresh is loading", () => {
    expect(shouldBlockTimelineForSnapshot(true, 0)).toBe(true);
    expect(shouldBlockTimelineForSnapshot(true, 1)).toBe(false);
    expect(shouldBlockTimelineForSnapshot(false, 0)).toBe(false);
  });

  it("tracks and clears snapshot failures per thread", () => {
    const first = updateThreadSnapshotError({}, "thread-a", "snapshot failed");
    const second = updateThreadSnapshotError(first, "thread-b", "timeout");
    const recovered = updateThreadSnapshotError(second, "thread-a", undefined);

    expect(recovered).toEqual({ "thread-b": "timeout" });
  });
});
