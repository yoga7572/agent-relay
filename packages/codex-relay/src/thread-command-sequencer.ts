import { randomUUID } from "node:crypto";

import type {
  JsonValue,
  QueuedInput,
  QueuedInputAcceptedAs,
  QueuedInputStatus,
  RelayStateStore,
} from "./relay-state-store.js";

export type ThreadCommandState =
  | { mode: "active"; turnId: string }
  | { mode: "idle" }
  | { mode: "read_only"; reason: string };

export type ThreadStartAttempt =
  | { kind: "started"; result?: JsonValue; turnId: string }
  | { kind: "state_changed" };

export type ThreadSteerAttempt =
  | { kind: "state_changed" }
  | { kind: "steered"; result?: JsonValue; turnId?: string };

export type ThreadCommandContext = {
  clientUserMessageId: string;
  inputId: string;
  originClientId?: string;
  payload: JsonValue;
  runtimeId: string;
  threadId: string;
};

export type ThreadSteerContext = ThreadCommandContext & {
  expectedTurnId: string;
};

export type ThreadCommandAdapter = {
  inspectThread(runtimeId: string, threadId: string): Promise<ThreadCommandState>;
  startTurn(context: ThreadCommandContext): Promise<ThreadStartAttempt>;
  steerTurn(context: ThreadSteerContext): Promise<ThreadSteerAttempt>;
};

export type ThreadCommandRequest = Omit<ThreadCommandContext, "inputId"> & {
  activeBehavior?: "queue" | "steer";
  inputId?: string;
};

export type ThreadCommandAcceptance = QueuedInput & {
  idempotent: boolean;
};

export type ThreadCommandSequencer = {
  acceptCommand(request: ThreadCommandRequest): Promise<ThreadCommandAcceptance>;
  cancelQueuedInput(inputId: string, now?: number): Promise<QueuedInput | undefined>;
  claimNextQueuedInput(threadId: string, now?: number): Promise<QueuedInput | undefined>;
  completeQueuedInput(
    inputId: string,
    result?: JsonValue,
    now?: number,
  ): Promise<QueuedInput | undefined>;
  failQueuedInput(inputId: string, error: string, now?: number): Promise<QueuedInput | undefined>;
  getAcceptedCommand(clientUserMessageId: string): Promise<ThreadCommandAcceptance | undefined>;
  listRecoverableQueuedInputs(threadId?: string): Promise<QueuedInput[]>;
  recoverQueuedInput(inputId: string, now?: number): Promise<QueuedInput | undefined>;
  runThreadOperation<T>(threadId: string, operation: () => Promise<T>): Promise<T>;
  startNextQueuedInput(threadId: string): Promise<ThreadCommandAcceptance | undefined>;
  steerQueuedInput(inputId: string): Promise<ThreadCommandAcceptance | undefined>;
};

type ThreadCommandSequencerOptions = {
  adapter: ThreadCommandAdapter;
  createInputId?: () => string;
  now?: () => number;
  store: RelayStateStore;
};

const recoverableQueueStatuses: QueuedInputStatus[] = ["claimed", "failed", "processing", "queued"];

export function createThreadCommandSequencer(
  options: ThreadCommandSequencerOptions,
): ThreadCommandSequencer {
  const createInputId = options.createInputId ?? randomUUID;
  const now = options.now ?? Date.now;
  const threadLocks = createKeyedSequencer();

  async function acceptCommand(request: ThreadCommandRequest): Promise<ThreadCommandAcceptance> {
    return threadLocks.run(request.threadId, async () => {
      const existing = await options.store.getQueuedInputByClientUserMessageId(
        request.clientUserMessageId,
      );
      if (existing) {
        assertIdempotencyScope(existing, request);
        return acceptance(existing, true);
      }

      const inputId = request.inputId ?? createInputId();
      const state = await options.adapter.inspectThread(request.runtimeId, request.threadId);
      return acceptFromState(request, inputId, state);
    });
  }

  async function acceptFromState(
    request: ThreadCommandRequest,
    inputId: string,
    state: ThreadCommandState,
  ): Promise<ThreadCommandAcceptance> {
    if (state.mode === "read_only") {
      return persistTerminalDecision(request, inputId, "read_only", "read_only", {
        reason: state.reason,
      });
    }
    if (state.mode === "active") {
      if ((request.activeBehavior ?? "queue") === "queue") {
        return persistTerminalDecision(request, inputId, "queued", "queued");
      }
      return persistAndSteer(request, inputId, state.turnId);
    }
    return persistAndStart(request, inputId);
  }

  async function persistTerminalDecision(
    request: ThreadCommandRequest,
    inputId: string,
    acceptedAs: QueuedInputAcceptedAs,
    status: QueuedInputStatus,
    result?: JsonValue,
  ) {
    const persisted = await options.store.createQueuedInput({
      acceptedAs,
      clientUserMessageId: request.clientUserMessageId,
      createdAt: now(),
      inputId,
      originClientId: request.originClientId,
      payload: request.payload,
      result,
      runtimeId: request.runtimeId,
      status,
      threadId: request.threadId,
    });
    assertIdempotencyScope(persisted, request);
    return acceptance(persisted, persisted.inputId !== inputId);
  }

  async function persistAndStart(request: ThreadCommandRequest, inputId: string) {
    const claimed = await persistAndClaim(request, inputId, "start");
    if (claimed.idempotent || claimed.status !== "processing") {
      return claimed;
    }

    try {
      const attempt = await options.adapter.startTurn(commandContext(claimed));
      if (attempt.kind === "state_changed") {
        return reclassifyAfterStartChange(request, claimed);
      }
      const completed = await options.store.compareAndSetQueuedInputStatus(
        claimed.inputId,
        "processing",
        {
          acceptedAs: "start",
          error: null,
          result: attempt.result ?? null,
          status: "completed",
          turnId: attempt.turnId,
        },
        now(),
      );
      return acceptance(completed ?? (await requireQueuedInput(claimed.inputId)), false);
    } catch (error) {
      return persistSideEffectFailure(claimed, error);
    }
  }

  async function persistAndSteer(
    request: ThreadCommandRequest,
    inputId: string,
    expectedTurnId: string,
  ) {
    const claimed = await persistAndClaim(request, inputId, "steering", expectedTurnId);
    if (claimed.idempotent || claimed.status !== "processing") {
      return claimed;
    }
    return steerClaimed(request, claimed, expectedTurnId, true);
  }

  async function persistAndClaim(
    request: ThreadCommandRequest,
    inputId: string,
    acceptedAs: "start" | "steering",
    turnId?: string,
  ): Promise<ThreadCommandAcceptance> {
    const persisted = await options.store.createQueuedInput({
      acceptedAs,
      clientUserMessageId: request.clientUserMessageId,
      createdAt: now(),
      inputId,
      originClientId: request.originClientId,
      payload: request.payload,
      runtimeId: request.runtimeId,
      status: "pending",
      threadId: request.threadId,
      turnId,
    });
    assertIdempotencyScope(persisted, request);
    if (persisted.inputId !== inputId) {
      return acceptance(persisted, true);
    }

    const claimed = await options.store.compareAndSetQueuedInputStatus(
      persisted.inputId,
      "pending",
      { status: "processing" },
      now(),
    );
    if (!claimed) {
      return acceptance(await requireQueuedInput(persisted.inputId), true);
    }
    return acceptance(claimed, false);
  }

  async function reclassifyAfterStartChange(
    request: ThreadCommandRequest,
    claimed: QueuedInput,
  ): Promise<ThreadCommandAcceptance> {
    const state = await options.adapter.inspectThread(request.runtimeId, request.threadId);
    if (state.mode === "read_only") {
      return reclassifyClaimed(claimed, "read_only", "read_only", { reason: state.reason });
    }
    if (state.mode === "active" && (request.activeBehavior ?? "queue") === "steer") {
      const steering = await options.store.compareAndSetQueuedInputStatus(
        claimed.inputId,
        "processing",
        { acceptedAs: "steering", status: "processing", turnId: state.turnId },
        now(),
      );
      if (!steering) {
        return acceptance(await requireQueuedInput(claimed.inputId), true);
      }
      return steerClaimed(request, steering, state.turnId, false);
    }
    return reclassifyClaimed(claimed, "queued", "queued");
  }

  async function steerClaimed(
    request: ThreadCommandRequest,
    claimed: QueuedInput,
    expectedTurnId: string,
    allowStateInspection: boolean,
  ): Promise<ThreadCommandAcceptance> {
    try {
      const attempt = await options.adapter.steerTurn({
        ...commandContext(claimed),
        expectedTurnId,
      });
      if (attempt.kind === "state_changed") {
        if (allowStateInspection) {
          const state = await options.adapter.inspectThread(request.runtimeId, request.threadId);
          if (state.mode === "read_only") {
            return reclassifyClaimed(claimed, "read_only", "read_only", {
              reason: state.reason,
            });
          }
        }
        return reclassifyClaimed(claimed, "queued", "queued");
      }
      const completed = await options.store.compareAndSetQueuedInputStatus(
        claimed.inputId,
        "processing",
        {
          acceptedAs: "steering",
          error: null,
          result: attempt.result ?? null,
          status: "completed",
          turnId: attempt.turnId ?? expectedTurnId,
        },
        now(),
      );
      return acceptance(completed ?? (await requireQueuedInput(claimed.inputId)), false);
    } catch (error) {
      return persistSideEffectFailure(claimed, error);
    }
  }

  async function reclassifyClaimed(
    claimed: QueuedInput,
    acceptedAs: "queued" | "read_only",
    status: "queued" | "read_only",
    result?: JsonValue,
  ) {
    const updated = await options.store.compareAndSetQueuedInputStatus(
      claimed.inputId,
      "processing",
      {
        acceptedAs,
        error: null,
        result: result ?? null,
        status,
        turnId: null,
      },
      now(),
    );
    return acceptance(updated ?? (await requireQueuedInput(claimed.inputId)), false);
  }

  async function persistSideEffectFailure(claimed: QueuedInput, error: unknown) {
    const failed = await options.store.compareAndSetQueuedInputStatus(
      claimed.inputId,
      "processing",
      { error: errorMessage(error), status: "failed" },
      now(),
    );
    return acceptance(failed ?? (await requireQueuedInput(claimed.inputId)), false);
  }

  async function claimNextQueuedInput(threadId: string, claimedAt = now()) {
    return threadLocks.run(threadId, async () => {
      const candidates = await options.store.listQueuedInputs({
        limit: 50,
        statuses: ["queued"],
        threadId,
      });
      for (const candidate of candidates) {
        if (candidate.acceptedAs !== "queued") {
          continue;
        }
        const claimed = await options.store.compareAndSetQueuedInputStatus(
          candidate.inputId,
          "queued",
          { error: null, status: "claimed" },
          claimedAt,
        );
        if (claimed) {
          return claimed;
        }
      }
      return undefined;
    });
  }

  async function startNextQueuedInput(
    threadId: string,
  ): Promise<ThreadCommandAcceptance | undefined> {
    return threadLocks.run(threadId, async () => {
      const candidates = await options.store.listQueuedInputs({
        limit: 50,
        statuses: ["queued"],
        threadId,
      });
      for (const candidate of candidates) {
        if (candidate.acceptedAs !== "queued") {
          continue;
        }
        const state = await options.adapter.inspectThread(candidate.runtimeId, threadId);
        if (state.mode === "active") {
          return undefined;
        }
        if (state.mode === "read_only") {
          const readOnly = await options.store.compareAndSetQueuedInputStatus(
            candidate.inputId,
            "queued",
            {
              acceptedAs: "read_only",
              error: null,
              result: { reason: state.reason },
              status: "read_only",
              turnId: null,
            },
            now(),
          );
          if (readOnly) {
            return acceptance(readOnly, false);
          }
          continue;
        }
        const processing = await options.store.compareAndSetQueuedInputStatus(
          candidate.inputId,
          "queued",
          {
            error: null,
            result: null,
            status: "processing",
            turnId: null,
          },
          now(),
        );
        if (!processing) {
          continue;
        }
        return startPersistedQueuedInput(processing);
      }
      return undefined;
    });
  }

  async function startPersistedQueuedInput(
    processing: QueuedInput,
  ): Promise<ThreadCommandAcceptance> {
    try {
      const attempt = await options.adapter.startTurn(commandContext(processing));
      if (attempt.kind === "state_changed") {
        return reclassifyClaimed(processing, "queued", "queued");
      }
      const completed = await options.store.compareAndSetQueuedInputStatus(
        processing.inputId,
        "processing",
        {
          acceptedAs: "start",
          error: null,
          result: attempt.result ?? null,
          status: "completed",
          turnId: attempt.turnId,
        },
        now(),
      );
      return acceptance(completed ?? (await requireQueuedInput(processing.inputId)), false);
    } catch (error) {
      return persistSideEffectFailure(processing, error);
    }
  }

  async function steerQueuedInput(inputId: string): Promise<ThreadCommandAcceptance | undefined> {
    const queued = await options.store.getQueuedInput(inputId);
    if (!queued) {
      return undefined;
    }
    return threadLocks.run(queued.threadId, async () => {
      const current = await options.store.getQueuedInput(inputId);
      if (!current) {
        return undefined;
      }
      if (
        current.acceptedAs !== "queued" ||
        (current.status !== "queued" && current.status !== "failed")
      ) {
        return acceptance(current, true);
      }

      const state = await options.adapter.inspectThread(current.runtimeId, current.threadId);
      if (state.mode === "read_only") {
        const readOnly = await options.store.compareAndSetQueuedInputStatus(
          current.inputId,
          current.status,
          {
            acceptedAs: "read_only",
            error: null,
            result: { reason: state.reason },
            status: "read_only",
            turnId: null,
          },
          now(),
        );
        return acceptance(readOnly ?? (await requireQueuedInput(current.inputId)), false);
      }

      if (state.mode === "idle") {
        const processing = await options.store.compareAndSetQueuedInputStatus(
          current.inputId,
          current.status,
          {
            error: null,
            result: null,
            status: "processing",
            turnId: null,
          },
          now(),
        );
        return processing
          ? startPersistedQueuedInput(processing)
          : acceptance(await requireQueuedInput(current.inputId), true);
      }

      const processing = await options.store.compareAndSetQueuedInputStatus(
        current.inputId,
        current.status,
        {
          error: null,
          result: null,
          status: "processing",
          turnId: state.turnId,
        },
        now(),
      );
      if (!processing) {
        return acceptance(await requireQueuedInput(current.inputId), true);
      }
      return steerClaimed(storedCommandRequest(processing), processing, state.turnId, true);
    });
  }

  async function mutateQueuedInput(
    inputId: string,
    expectedStatuses: QueuedInputStatus[],
    patch: { error?: string | null; result?: JsonValue | null; status: QueuedInputStatus },
    updatedAt: number,
  ) {
    const input = await options.store.getQueuedInput(inputId);
    if (!input || input.acceptedAs !== "queued") {
      return undefined;
    }
    return threadLocks.run(input.threadId, () =>
      options.store.compareAndSetQueuedInputStatus(inputId, expectedStatuses, patch, updatedAt),
    );
  }

  async function requireQueuedInput(inputId: string) {
    const input = await options.store.getQueuedInput(inputId);
    if (!input) {
      throw new Error(`Queued input ${inputId} disappeared during command sequencing`);
    }
    return input;
  }

  return {
    acceptCommand,
    cancelQueuedInput(inputId, cancelledAt = now()) {
      return mutateQueuedInput(
        inputId,
        ["claimed", "failed", "processing", "queued"],
        { status: "cancelled" },
        cancelledAt,
      );
    },
    claimNextQueuedInput,
    completeQueuedInput(inputId, result, completedAt = now()) {
      return mutateQueuedInput(
        inputId,
        ["claimed", "processing"],
        { error: null, result: result ?? null, status: "completed" },
        completedAt,
      );
    },
    failQueuedInput(inputId, error, failedAt = now()) {
      return mutateQueuedInput(
        inputId,
        ["claimed", "processing"],
        { error, status: "failed" },
        failedAt,
      );
    },
    async getAcceptedCommand(clientUserMessageId) {
      const input = await options.store.getQueuedInputByClientUserMessageId(clientUserMessageId);
      return input ? acceptance(input, true) : undefined;
    },
    async listRecoverableQueuedInputs(threadId) {
      const inputs = await options.store.listQueuedInputs({
        limit: 1_000,
        statuses: recoverableQueueStatuses,
        threadId,
      });
      return inputs.filter((input) => input.acceptedAs === "queued");
    },
    recoverQueuedInput(inputId, recoveredAt = now()) {
      return mutateQueuedInput(
        inputId,
        ["claimed", "failed", "processing"],
        { error: null, result: null, status: "queued" },
        recoveredAt,
      );
    },
    runThreadOperation(threadId, operation) {
      return threadLocks.run(threadId, operation);
    },
    startNextQueuedInput,
    steerQueuedInput,
  };
}

function commandContext(input: QueuedInput): ThreadCommandContext {
  return {
    clientUserMessageId: input.clientUserMessageId,
    inputId: input.inputId,
    originClientId: input.originClientId,
    payload: input.payload,
    runtimeId: input.runtimeId,
    threadId: input.threadId,
  };
}

function storedCommandRequest(input: QueuedInput): ThreadCommandRequest {
  return commandContext(input);
}

function acceptance(input: QueuedInput, idempotent: boolean): ThreadCommandAcceptance {
  return { ...input, idempotent };
}

function assertIdempotencyScope(input: QueuedInput, request: ThreadCommandRequest) {
  if (input.threadId !== request.threadId) {
    throw new Error(
      `clientUserMessageId ${request.clientUserMessageId} is already bound to thread ${input.threadId}`,
    );
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function createKeyedSequencer() {
  const tails = new Map<string, Promise<void>>();

  return {
    async run<T>(key: string, callback: () => Promise<T>) {
      const previous = tails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = previous.then(() => gate);
      tails.set(key, tail);
      await previous;
      try {
        return await callback();
      } finally {
        release();
        if (tails.get(key) === tail) {
          tails.delete(key);
        }
      }
    },
  };
}
