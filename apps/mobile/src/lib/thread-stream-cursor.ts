export type ThreadStreamCursorSeed = {
  runtimeId: string;
  snapshotSeq: number;
  threadId: string;
};

export type ThreadStreamEventIdentity = {
  eventId?: string | null;
  runtimeId: string;
  seq?: number | null;
  threadId: string;
};

export type ThreadStreamCursorSnapshot = {
  lastSeq: number;
  runtimeId: string;
  snapshotSeq: number;
  threadId: string;
};

export type ThreadStreamCursorDecision = {
  apply: boolean;
  lastSeq?: number;
  reason:
    | "accepted"
    | "duplicate-event"
    | "duplicate-sequence"
    | "runtime-mismatch"
    | "unseeded"
    | "untracked";
};

type CursorEntry = ThreadStreamCursorSnapshot & {
  seenEventIds: Set<string>;
};

export function createThreadStreamCursorStore() {
  const cursors = new Map<string, CursorEntry>();

  function decide(event: ThreadStreamEventIdentity): ThreadStreamCursorDecision {
    assertIdentifier(event.threadId, "threadId");
    assertIdentifier(event.runtimeId, "runtimeId");
    if (event.seq !== undefined && event.seq !== null) {
      assertSequence(event.seq, "seq");
    }

    const current = cursors.get(event.threadId);
    if (!current) {
      return { apply: false, reason: "unseeded" };
    }
    if (current.runtimeId !== event.runtimeId) {
      return {
        apply: false,
        lastSeq: current.lastSeq,
        reason: "runtime-mismatch",
      };
    }

    const eventId = event.eventId || undefined;
    const duplicateEvent = eventId ? current.seenEventIds.has(eventId) : false;
    if (duplicateEvent) {
      return {
        apply: false,
        lastSeq: current.lastSeq,
        reason: "duplicate-event",
      };
    }
    if (event.seq !== undefined && event.seq !== null && event.seq <= current.lastSeq) {
      return {
        apply: false,
        lastSeq: current.lastSeq,
        reason: "duplicate-sequence",
      };
    }
    return {
      apply: true,
      lastSeq: event.seq ?? current.lastSeq,
      reason: eventId || event.seq !== undefined ? "accepted" : "untracked",
    };
  }

  function commit(event: ThreadStreamEventIdentity): ThreadStreamCursorDecision {
    const decision = decide(event);
    if (!decision.apply) {
      return decision;
    }

    const current = cursors.get(event.threadId)!;
    if (event.seq !== undefined && event.seq !== null) {
      current.lastSeq = event.seq;
    }
    if (event.eventId) {
      current.seenEventIds.add(event.eventId);
    }
    return { ...decision, lastSeq: current.lastSeq };
  }

  return {
    seed(seed: ThreadStreamCursorSeed) {
      assertIdentifier(seed.threadId, "threadId");
      assertIdentifier(seed.runtimeId, "runtimeId");
      assertSequence(seed.snapshotSeq, "snapshotSeq");

      const current = cursors.get(seed.threadId);
      if (!current || current.runtimeId !== seed.runtimeId) {
        const next: CursorEntry = {
          lastSeq: seed.snapshotSeq,
          runtimeId: seed.runtimeId,
          seenEventIds: new Set(),
          snapshotSeq: seed.snapshotSeq,
          threadId: seed.threadId,
        };
        cursors.set(seed.threadId, next);
        return snapshot(next);
      }

      current.snapshotSeq = Math.max(current.snapshotSeq, seed.snapshotSeq);
      current.lastSeq = Math.max(current.lastSeq, seed.snapshotSeq);
      return snapshot(current);
    },

    commit,
    decide,

    get(threadId: string) {
      const current = cursors.get(threadId);
      return current ? snapshot(current) : undefined;
    },

    reset(threadId: string) {
      cursors.delete(threadId);
    },
  };
}

function snapshot(cursor: CursorEntry): ThreadStreamCursorSnapshot {
  return {
    lastSeq: cursor.lastSeq,
    runtimeId: cursor.runtimeId,
    snapshotSeq: cursor.snapshotSeq,
    threadId: cursor.threadId,
  };
}

function assertIdentifier(value: string, name: string) {
  if (!value) {
    throw new TypeError(`${name} must not be empty.`);
  }
}

function assertSequence(value: number, name: string) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer.`);
  }
}
