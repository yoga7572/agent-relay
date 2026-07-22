import type { ThreadSummary } from "codex-relay/api-schema";

export const threadPresenceHeartbeatIntervalMs = 30_000;

export type ThreadPresenceState = "background" | "composing" | "viewing";

export type ThreadPresenceHeartbeatRequest = {
  clientId: string;
  lastConfirmedSeq?: number;
  state: ThreadPresenceState;
};

type ThreadPresenceTiming = {
  expiresAtMs: number;
  lastHeartbeatAtMs: number;
};

export type ClientThreadPresence = ThreadPresenceTiming &
  ThreadPresenceHeartbeatRequest & {
    evidence: "client_heartbeat";
    threadId: string;
  };

export type RuntimeThreadPresence = ThreadPresenceTiming & {
  clientId: string;
  evidence: "runtime_connected";
  threadId: string;
};

export type ThreadPresence = ClientThreadPresence | RuntimeThreadPresence;

export type ThreadPresenceResponse = {
  presence: ThreadPresence[];
  selfClientId?: string;
};

export type ThreadPresenceHeartbeatUpdate = ThreadPresenceHeartbeatRequest & {
  threadId: string;
};

export type ThreadPresenceHeartbeatController = {
  pulse(): Promise<void>;
  start(): Promise<void>;
  stop(): void;
};

type ThreadPresenceHeartbeatOptions = {
  cancelInterval?: (handle: unknown) => void;
  intervalMs?: number;
  onError?: (error: unknown) => void;
  readPresence: () => ThreadPresenceHeartbeatUpdate | undefined;
  scheduleInterval?: (callback: () => void, intervalMs: number) => unknown;
  send: (presence: ThreadPresenceHeartbeatUpdate) => Promise<unknown> | unknown;
};

export function concurrentTurnMessage(thread: ThreadSummary | undefined) {
  if (thread?.state !== "running" || thread.activeTurnOrigin !== "external") {
    return undefined;
  }

  return "Another client is running this thread. Live output is mirrored here and new input is queued. A separately launched Codex App window may need to reopen the task to see phone turns.";
}

export function createThreadPresenceHeartbeat(
  options: ThreadPresenceHeartbeatOptions,
): ThreadPresenceHeartbeatController {
  const intervalMs = options.intervalMs ?? threadPresenceHeartbeatIntervalMs;
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) {
    throw new RangeError("intervalMs must be a positive safe integer.");
  }

  const scheduleInterval =
    options.scheduleInterval ??
    ((callback: () => void, delayMs: number) => setInterval(callback, delayMs));
  const cancelInterval =
    options.cancelInterval ??
    ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>));
  let intervalHandle: unknown;
  let inFlight: Promise<void> | undefined;
  let stopped = true;

  function pulse() {
    if (stopped) {
      return Promise.resolve();
    }
    if (inFlight) {
      return inFlight;
    }
    const presence = options.readPresence();
    if (!presence) {
      return Promise.resolve();
    }

    const request = Promise.resolve(options.send({ ...presence }))
      .then(() => undefined)
      .catch((error: unknown) => {
        options.onError?.(error);
      })
      .finally(() => {
        inFlight = undefined;
      });
    inFlight = request;
    return request;
  }

  return {
    pulse,
    start() {
      if (stopped) {
        stopped = false;
        intervalHandle = scheduleInterval(() => {
          void pulse();
        }, intervalMs);
      }
      return pulse();
    },
    stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      if (intervalHandle !== undefined) {
        cancelInterval(intervalHandle);
        intervalHandle = undefined;
      }
    },
  };
}

export function parseThreadPresenceResponse(payload: unknown): ThreadPresenceResponse {
  const root = objectValue(payload);
  if (!root || !Array.isArray(root.presence)) {
    throw new TypeError("Agent Relay returned an invalid thread presence response.");
  }
  const selfClientId =
    root.selfClientId === undefined ? undefined : requiredString(root.selfClientId, "selfClientId");
  return {
    presence: root.presence.map(parseThreadPresence),
    ...(selfClientId === undefined ? {} : { selfClientId }),
  };
}

function parseThreadPresence(value: unknown): ThreadPresence {
  const presence = objectValue(value);
  if (!presence) {
    throw new TypeError("Agent Relay returned an invalid thread presence entry.");
  }
  const common = {
    clientId: requiredString(presence.clientId, "clientId"),
    expiresAtMs: nonNegativeInteger(presence.expiresAtMs, "expiresAtMs"),
    lastHeartbeatAtMs: nonNegativeInteger(presence.lastHeartbeatAtMs, "lastHeartbeatAtMs"),
    threadId: requiredString(presence.threadId, "threadId"),
  };
  if (presence.evidence === "runtime_connected") {
    return { ...common, evidence: "runtime_connected" };
  }
  if (presence.evidence !== "client_heartbeat") {
    throw new TypeError("Thread presence evidence is invalid.");
  }

  const state = presence.state;
  if (state !== "background" && state !== "composing" && state !== "viewing") {
    throw new TypeError("Thread presence state is invalid.");
  }
  const lastConfirmedSeq = optionalNonNegativeInteger(
    presence.lastConfirmedSeq,
    "lastConfirmedSeq",
  );
  return {
    ...common,
    clientId: common.clientId,
    evidence: "client_heartbeat",
    ...(lastConfirmedSeq === undefined ? {} : { lastConfirmedSeq }),
    state,
  };
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function requiredString(value: unknown, field: string) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`Thread presence ${field} is invalid.`);
  }
  return value;
}

function nonNegativeInteger(value: unknown, field: string) {
  const parsed = optionalNonNegativeInteger(value, field);
  if (parsed === undefined) {
    throw new TypeError(`Thread presence ${field} is invalid.`);
  }
  return parsed;
}

function optionalNonNegativeInteger(value: unknown, field: string) {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`Thread presence ${field} is invalid.`);
  }
  return value;
}
