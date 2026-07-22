export const threadPresenceTtlMs = 90_000;

export type ThreadPresenceState = "background" | "composing" | "viewing";

export type ClientThreadPresenceUpdate = {
  clientId: string;
  evidence: "client_heartbeat";
  lastConfirmedSeq?: number;
  state: ThreadPresenceState;
  threadId: string;
};

export type RuntimeThreadPresenceUpdate = {
  clientId: string;
  evidence: "runtime_connected";
  threadId: string;
};

export type ThreadPresenceUpdate = ClientThreadPresenceUpdate | RuntimeThreadPresenceUpdate;

type ThreadPresenceTiming = {
  expiresAtMs: number;
  lastHeartbeatAtMs: number;
};

export type ClientThreadPresence = ClientThreadPresenceUpdate & ThreadPresenceTiming;
export type RuntimeThreadPresence = RuntimeThreadPresenceUpdate & ThreadPresenceTiming;
export type ThreadPresence = ClientThreadPresence | RuntimeThreadPresence;

export type ThreadPresenceStoreOptions = {
  now?: () => number;
  ttlMs?: number;
};

export function createThreadPresenceStore(options: ThreadPresenceStoreOptions = {}) {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? threadPresenceTtlMs;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new RangeError("ttlMs must be a positive safe integer.");
  }

  const presenceByKey = new Map<string, ThreadPresence>();

  function upsert(update: ThreadPresenceUpdate): ThreadPresence {
    const threadId = identifier(update.threadId, "threadId");
    const clientId = identifier(update.clientId, "clientId");
    const key = presenceKey(threadId, clientId);
    const lastHeartbeatAtMs = timestamp(now());
    let current = presenceByKey.get(key);
    if (current && current.expiresAtMs <= lastHeartbeatAtMs) {
      presenceByKey.delete(key);
      current = undefined;
    }
    if (current && current.evidence !== update.evidence) {
      throw new TypeError("A presence record cannot change its evidence type.");
    }

    const timing = {
      expiresAtMs: lastHeartbeatAtMs + ttlMs,
      lastHeartbeatAtMs,
    };

    let next: ThreadPresence;
    if (update.evidence === "runtime_connected") {
      assertRuntimeEvidence(update);
      next = {
        clientId,
        evidence: "runtime_connected",
        threadId,
        ...timing,
      };
    } else {
      assertPresenceState(update.state);
      const lastConfirmedSeq = confirmedSequence(update.lastConfirmedSeq);
      const currentConfirmedSeq =
        current?.evidence === "client_heartbeat" ? current.lastConfirmedSeq : undefined;
      next = {
        clientId,
        evidence: "client_heartbeat",
        state: update.state,
        threadId,
        ...timing,
        ...(lastConfirmedSeq !== undefined || currentConfirmedSeq !== undefined
          ? { lastConfirmedSeq: Math.max(lastConfirmedSeq ?? 0, currentConfirmedSeq ?? 0) }
          : {}),
      };
    }

    presenceByKey.set(key, next);
    return copyPresence(next);
  }

  function list(threadId: string): ThreadPresence[] {
    const normalizedThreadId = identifier(threadId, "threadId");
    sweepAt(timestamp(now()));
    return [...presenceByKey.values()]
      .filter((presence) => presence.threadId === normalizedThreadId)
      .sort(
        (left, right) =>
          right.lastHeartbeatAtMs - left.lastHeartbeatAtMs ||
          left.clientId.localeCompare(right.clientId),
      )
      .map(copyPresence);
  }

  function remove(threadId: string, clientId: string) {
    return presenceByKey.delete(
      presenceKey(identifier(threadId, "threadId"), identifier(clientId, "clientId")),
    );
  }

  function sweep() {
    return sweepAt(timestamp(now()));
  }

  function sweepAt(nowMs: number) {
    let removed = 0;
    for (const [key, presence] of presenceByKey) {
      if (presence.expiresAtMs > nowMs) {
        continue;
      }
      presenceByKey.delete(key);
      removed += 1;
    }
    return removed;
  }

  return { list, remove, sweep, upsert };
}

export type ThreadPresenceStore = ReturnType<typeof createThreadPresenceStore>;

function presenceKey(threadId: string, clientId: string) {
  return `${threadId}\u0000${clientId}`;
}

function identifier(value: string, name: string) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) {
    throw new TypeError(`${name} must not be empty.`);
  }
  return normalized;
}

function timestamp(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("now() must return a non-negative safe integer.");
  }
  return value;
}

function confirmedSequence(value: number | undefined) {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("lastConfirmedSeq must be a non-negative safe integer.");
  }
  return value;
}

function assertPresenceState(value: string) {
  if (value !== "background" && value !== "composing" && value !== "viewing") {
    throw new TypeError("state must be background, composing, or viewing.");
  }
}

function assertRuntimeEvidence(update: RuntimeThreadPresenceUpdate) {
  const untrusted = update as RuntimeThreadPresenceUpdate & {
    lastConfirmedSeq?: unknown;
    state?: unknown;
  };
  if ("state" in untrusted || "lastConfirmedSeq" in untrusted) {
    throw new TypeError("runtime_connected evidence cannot claim UI state or confirmed events.");
  }
}

function copyPresence(presence: ThreadPresence): ThreadPresence {
  return { ...presence };
}
