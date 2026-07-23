import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import type { InValue, Row } from "@libsql/client/node";

import { connect } from "./libsql-database.js";

type StateQueryableDatabase = Pick<ReturnType<typeof connect>, "prepare">;

export const runtimeEventRetentionMs = 24 * 60 * 60 * 1_000;
export const runtimeEventMaxRows = 20_000;

export type JsonValue =
  | boolean
  | number
  | string
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type RuntimeEventInput = {
  createdAt?: number;
  eventId: string;
  itemId?: string;
  occurredAt?: number;
  originClientId?: string;
  payload: JsonValue;
  runtimeId: string;
  threadId?: string;
  turnId?: string;
  type: string;
};

export type RuntimeEvent = {
  createdAt: number;
  eventId: string;
  itemId?: string;
  occurredAt: number;
  originClientId?: string;
  payload: JsonValue;
  runtimeId: string;
  seq: number;
  threadId?: string;
  turnId?: string;
  type: string;
};

export type RuntimeEventListOptions = {
  limit?: number;
  runtimeId?: string;
  threadId?: string;
  throughSeq?: number;
};

export type RuntimeEventReplayWindow = {
  earliestSeq?: number;
  latestSeq: number;
};

export type ThreadRuntimeOwnerKind = "desktop" | "relay" | "shared";

export type ThreadRuntimeOwnerInput = {
  owner: ThreadRuntimeOwnerKind;
  runtimeId: string;
  threadId: string;
};

export type ThreadRuntimeOwner = ThreadRuntimeOwnerInput & {
  createdAt: number;
  updatedAt: number;
};

export type QueuedInputAcceptedAs = "queued" | "read_only" | "start" | "steering";
export type QueuedInputStatus =
  | "accepted"
  | "cancelled"
  | "claimed"
  | "completed"
  | "expired"
  | "failed"
  | "pending"
  | "processing"
  | "queued"
  | "read_only"
  | "started"
  | "steering";

export type QueuedInputInput = {
  acceptedAs: QueuedInputAcceptedAs;
  clientUserMessageId: string;
  createdAt?: number;
  error?: string;
  inputId: string;
  originClientId?: string;
  payload: JsonValue;
  result?: JsonValue;
  runtimeId: string;
  status: QueuedInputStatus;
  threadId: string;
  turnId?: string;
  updatedAt?: number;
};

export type QueuedInput = {
  acceptedAs: QueuedInputAcceptedAs;
  clientUserMessageId: string;
  createdAt: number;
  error?: string;
  inputId: string;
  originClientId?: string;
  payload: JsonValue;
  result?: JsonValue;
  runtimeId: string;
  status: QueuedInputStatus;
  threadId: string;
  turnId?: string;
  updatedAt: number;
};

export type QueuedInputPatch = {
  acceptedAs?: QueuedInputAcceptedAs;
  error?: string | null;
  originClientId?: string | null;
  payload?: JsonValue;
  result?: JsonValue | null;
  runtimeId?: string;
  status?: QueuedInputStatus;
  threadId?: string;
  turnId?: string | null;
};

export type QueuedInputCasPatch = QueuedInputPatch & {
  status: QueuedInputStatus;
};

export type QueuedInputListOptions = {
  limit?: number;
  statuses?: QueuedInputStatus[];
  threadId?: string;
};

export type DesktopCanaryStatus =
  | "canary_required"
  | "disabled"
  | "failed"
  | "invalidated"
  | "prepared"
  | "verified";

export type DesktopCanaryInput = {
  appBuild?: string;
  appVersion: string;
  canaryId?: string;
  codexHome: string;
  createdAt?: number;
  daemonVersion: string;
  details?: JsonValue;
  failureReason?: string;
  protocolFingerprint: string;
  providerFingerprint: string;
  status: DesktopCanaryStatus;
};

export type DesktopCanary = {
  appBuild?: string;
  appVersion: string;
  canaryId: string;
  codexHome: string;
  createdAt: number;
  daemonVersion: string;
  details?: JsonValue;
  failureReason?: string;
  protocolFingerprint: string;
  providerFingerprint: string;
  status: DesktopCanaryStatus;
};

export type DesktopCanaryListOptions = {
  limit?: number;
  status?: DesktopCanaryStatus;
};

export type RuntimeEventPruneOptions = {
  maxAgeMs?: number;
  maxEvents?: number;
  now?: number;
};

export type RuntimeEventPruneResult = {
  deleted: number;
  latestSeq: number;
  remaining: number;
};

export type RelayStateStoreOptions = {
  now?: () => number;
  runtimeEventMaxRows?: number;
  runtimeEventRetentionMs?: number;
};

export type RelayStateStore = {
  appendEvent(input: RuntimeEventInput): Promise<RuntimeEvent>;
  compareAndSetQueuedInputStatus(
    inputId: string,
    expectedStatus: QueuedInputStatus | QueuedInputStatus[],
    patch: QueuedInputCasPatch,
    now?: number,
  ): Promise<QueuedInput | undefined>;
  createQueuedInput(input: QueuedInputInput): Promise<QueuedInput>;
  deleteQueuedInput(inputId: string): Promise<boolean>;
  getQueuedInput(inputId: string): Promise<QueuedInput | undefined>;
  getQueuedInputByClientUserMessageId(
    clientUserMessageId: string,
  ): Promise<QueuedInput | undefined>;
  getThreadRuntimeOwner(threadId: string): Promise<ThreadRuntimeOwner | undefined>;
  latestDesktopCanary(status?: DesktopCanaryStatus): Promise<DesktopCanary | undefined>;
  latestSeq(): Promise<number>;
  eventReplayWindow(): Promise<RuntimeEventReplayWindow>;
  listDesktopCanaries(options?: DesktopCanaryListOptions): Promise<DesktopCanary[]>;
  listEventsAfter(afterSeq: number, options?: RuntimeEventListOptions): Promise<RuntimeEvent[]>;
  listQueuedInputs(options?: QueuedInputListOptions): Promise<QueuedInput[]>;
  pruneEvents(options?: RuntimeEventPruneOptions): Promise<RuntimeEventPruneResult>;
  recordDesktopCanary(input: DesktopCanaryInput): Promise<DesktopCanary>;
  updateQueuedInput(
    inputId: string,
    patch: QueuedInputPatch,
    now?: number,
  ): Promise<QueuedInput | undefined>;
  upsertThreadRuntimeOwner(
    input: ThreadRuntimeOwnerInput,
    now?: number,
  ): Promise<ThreadRuntimeOwner>;
};

const runtimeEventColumns = `
  seq,
  event_id AS eventId,
  event_type AS type,
  runtime_id AS runtimeId,
  thread_id AS threadId,
  turn_id AS turnId,
  item_id AS itemId,
  origin_client_id AS originClientId,
  payload,
  occurred_at AS occurredAt,
  created_at AS createdAt
`;

const queuedInputColumns = `
  input_id AS inputId,
  client_user_message_id AS clientUserMessageId,
  runtime_id AS runtimeId,
  thread_id AS threadId,
  turn_id AS turnId,
  origin_client_id AS originClientId,
  payload,
  accepted_as AS acceptedAs,
  status,
  result,
  error,
  created_at AS createdAt,
  updated_at AS updatedAt
`;

const desktopCanaryColumns = `
  canary_id AS canaryId,
  app_build AS appBuild,
  app_version AS appVersion,
  daemon_version AS daemonVersion,
  protocol_fingerprint AS protocolFingerprint,
  provider_fingerprint AS providerFingerprint,
  codex_home AS codexHome,
  status,
  failure_reason AS failureReason,
  details,
  created_at AS createdAt
`;

export async function createRelayStateStore(
  path: string,
  options: RelayStateStoreOptions = {},
): Promise<RelayStateStore> {
  if (path !== ":memory:") {
    await mkdir(dirname(path), { recursive: true });
  }

  const db = connect(path);
  const withWriteLock = createExclusiveLock();
  const retainedEventMaxRows = normalizePositiveInteger(
    options.runtimeEventMaxRows ?? runtimeEventMaxRows,
    "runtimeEventMaxRows",
  );
  const retainedEventMaxAgeMs = normalizeNonNegativeInteger(
    options.runtimeEventRetentionMs ?? runtimeEventRetentionMs,
    "runtimeEventRetentionMs",
  );
  const now = options.now ?? Date.now;
  await db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS runtime_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      event_type TEXT NOT NULL,
      runtime_id TEXT NOT NULL,
      thread_id TEXT,
      turn_id TEXT,
      item_id TEXT,
      origin_client_id TEXT,
      payload TEXT NOT NULL,
      occurred_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS runtime_events_runtime_seq
      ON runtime_events(runtime_id, seq);
    CREATE INDEX IF NOT EXISTS runtime_events_thread_seq
      ON runtime_events(thread_id, seq);
    CREATE INDEX IF NOT EXISTS runtime_events_created_at
      ON runtime_events(created_at);

    CREATE TABLE IF NOT EXISTS thread_runtime_owners (
      thread_id TEXT PRIMARY KEY,
      runtime_id TEXT NOT NULL,
      owner TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS thread_runtime_owners_runtime
      ON thread_runtime_owners(runtime_id, owner);

    CREATE TABLE IF NOT EXISTS queued_inputs (
      input_id TEXT PRIMARY KEY,
      client_user_message_id TEXT NOT NULL UNIQUE,
      runtime_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      turn_id TEXT,
      origin_client_id TEXT,
      payload TEXT NOT NULL,
      accepted_as TEXT NOT NULL,
      status TEXT NOT NULL,
      result TEXT,
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS queued_inputs_thread_status_created
      ON queued_inputs(thread_id, status, created_at);

    CREATE TABLE IF NOT EXISTS desktop_canaries (
      canary_id TEXT PRIMARY KEY,
      app_build TEXT,
      app_version TEXT NOT NULL,
      daemon_version TEXT NOT NULL,
      protocol_fingerprint TEXT NOT NULL,
      provider_fingerprint TEXT NOT NULL,
      codex_home TEXT NOT NULL,
      status TEXT NOT NULL,
      failure_reason TEXT,
      details TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS desktop_canaries_created_at
      ON desktop_canaries(created_at DESC);
  `);

  async function getRuntimeEvent(eventId: string, database: StateQueryableDatabase = db) {
    const row = await database
      .prepare(`SELECT ${runtimeEventColumns} FROM runtime_events WHERE event_id = ?`)
      .get(eventId);
    return row ? parseRuntimeEvent(row) : undefined;
  }

  async function getQueuedInput(inputId: string, database: StateQueryableDatabase = db) {
    const row = await database
      .prepare(`SELECT ${queuedInputColumns} FROM queued_inputs WHERE input_id = ?`)
      .get(inputId);
    return row ? parseQueuedInput(row) : undefined;
  }

  async function getQueuedInputByClientUserMessageId(
    clientUserMessageId: string,
    database: StateQueryableDatabase = db,
  ) {
    const row = await database
      .prepare(
        `SELECT ${queuedInputColumns}
         FROM queued_inputs
         WHERE client_user_message_id = ?`,
      )
      .get(clientUserMessageId);
    return row ? parseQueuedInput(row) : undefined;
  }

  async function getDesktopCanary(canaryId: string, database: StateQueryableDatabase = db) {
    const row = await database
      .prepare(`SELECT ${desktopCanaryColumns} FROM desktop_canaries WHERE canary_id = ?`)
      .get(canaryId);
    return row ? parseDesktopCanary(row) : undefined;
  }

  async function eventReplayWindow(
    database: StateQueryableDatabase = db,
  ): Promise<RuntimeEventReplayWindow> {
    const row = await database
      .prepare(
        `SELECT
           (SELECT MIN(seq) FROM runtime_events) AS earliestSeq,
           MAX(value) AS latestSeq
         FROM (
           SELECT COALESCE(MAX(seq), 0) AS value FROM runtime_events
           UNION ALL
           SELECT COALESCE(
             (SELECT seq FROM sqlite_sequence WHERE name = 'runtime_events'),
             0
           ) AS value
         )`,
      )
      .get();
    return {
      earliestSeq:
        row?.earliestSeq === null || row?.earliestSeq === undefined
          ? undefined
          : Number(row.earliestSeq),
      latestSeq: Number(row?.latestSeq ?? 0),
    };
  }

  async function latestSeq(database: StateQueryableDatabase = db) {
    return (await eventReplayWindow(database)).latestSeq;
  }

  async function deleteExpiredRuntimeEvents(database: StateQueryableDatabase, cutoff: number) {
    const result = await database
      .prepare("DELETE FROM runtime_events WHERE created_at < ?")
      .run(cutoff);
    return Number(result.rowsAffected);
  }

  async function runtimeEventCount(database: StateQueryableDatabase) {
    const row = await database.prepare("SELECT COUNT(*) AS count FROM runtime_events").get();
    return Number(row?.count ?? 0);
  }

  async function deleteOldestRuntimeEvents(database: StateQueryableDatabase, count: number) {
    if (count <= 0) {
      return 0;
    }
    const result = await database
      .prepare(
        `DELETE FROM runtime_events
         WHERE seq IN (
           SELECT seq
           FROM runtime_events
           ORDER BY seq ASC
           LIMIT ?
         )`,
      )
      .run(count);
    return Number(result.rowsAffected);
  }

  async function pruneRuntimeEvents(
    database: StateQueryableDatabase,
    pruneOptions: Required<RuntimeEventPruneOptions>,
  ): Promise<RuntimeEventPruneResult> {
    let deleted = await deleteExpiredRuntimeEvents(
      database,
      pruneOptions.now - pruneOptions.maxAgeMs,
    );
    let remaining = await runtimeEventCount(database);
    if (remaining > pruneOptions.maxEvents) {
      const overflow = await deleteOldestRuntimeEvents(
        database,
        remaining - pruneOptions.maxEvents,
      );
      deleted += overflow;
      remaining -= overflow;
    }
    return {
      deleted,
      latestSeq: await latestSeq(database),
      remaining,
    };
  }

  async function enforceRuntimeEventCapAfterAppend(
    database: StateQueryableDatabase,
    appendedSeq: number,
  ) {
    const earliest = await database.prepare("SELECT MIN(seq) AS seq FROM runtime_events").get();
    const earliestSeq = Number(earliest?.seq ?? appendedSeq);
    if (appendedSeq - earliestSeq + 1 <= retainedEventMaxRows) {
      return;
    }

    const count = await runtimeEventCount(database);
    if (count <= retainedEventMaxRows) {
      return;
    }

    // Leave headroom so a hot delta stream does not scan and delete on every append.
    const targetRows = Math.max(1, Math.floor(retainedEventMaxRows * 0.9));
    await deleteOldestRuntimeEvents(database, count - targetRows);
  }

  const pruneOnOpen = db.transaction((transaction) =>
    pruneRuntimeEvents(transaction, {
      maxAgeMs: retainedEventMaxAgeMs,
      maxEvents: retainedEventMaxRows,
      now: now(),
    }),
  );
  await withWriteLock(pruneOnOpen);

  return {
    async appendEvent(input) {
      assertNonEmpty(input.eventId, "eventId");
      assertNonEmpty(input.runtimeId, "runtimeId");
      assertNonEmpty(input.type, "type");
      const append = db.transaction(async (transaction) => {
        const retentionNow = now();
        const retentionCutoff = retentionNow - retainedEventMaxAgeMs;
        await deleteExpiredRuntimeEvents(transaction, retentionCutoff);

        const existing = await getRuntimeEvent(input.eventId, transaction);
        if (existing) {
          return { event: existing, status: "persisted" } as const;
        }

        const createdAt = input.createdAt ?? retentionNow;
        if (createdAt < retentionCutoff) {
          return { createdAt, retentionCutoff, status: "expired" } as const;
        }
        const occurredAt = input.occurredAt ?? createdAt;
        await transaction
          .prepare(
            `INSERT INTO runtime_events (
               event_id,
               event_type,
               runtime_id,
               thread_id,
               turn_id,
               item_id,
               origin_client_id,
               payload,
               occurred_at,
               created_at
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.eventId,
            input.type,
            input.runtimeId,
            input.threadId ?? null,
            input.turnId ?? null,
            input.itemId ?? null,
            input.originClientId ?? null,
            serializeJson(input.payload),
            occurredAt,
            createdAt,
          );

        const event = await getRuntimeEvent(input.eventId, transaction);
        if (!event) {
          throw new Error(`Failed to persist runtime event ${input.eventId}`);
        }
        await enforceRuntimeEventCapAfterAppend(transaction, event.seq);
        return { event, status: "persisted" } as const;
      });
      const result = await withWriteLock(append);
      if (result.status === "expired") {
        throw new Error(
          `Runtime event ${input.eventId} createdAt ${result.createdAt} predates retention cutoff ${result.retentionCutoff}`,
        );
      }
      return result.event;
    },

    async compareAndSetQueuedInputStatus(inputId, expectedStatus, patch, now = Date.now()) {
      const expectedStatuses = Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus];
      if (expectedStatuses.length === 0) {
        throw new Error("expectedStatus must contain at least one status");
      }

      const compareAndSet = db.transaction(async (transaction) => {
        const { args, assignments } = queuedInputPatchAssignments(patch);
        assignments.push("updated_at = ?");
        args.push(now, inputId, ...expectedStatuses);
        const placeholders = expectedStatuses.map(() => "?").join(", ");
        const result = await transaction
          .prepare(
            `UPDATE queued_inputs
             SET ${assignments.join(", ")}
             WHERE input_id = ? AND status IN (${placeholders})`,
          )
          .run(...args);
        if (Number(result.rowsAffected) !== 1) {
          return undefined;
        }
        return getQueuedInput(inputId, transaction);
      });
      return withWriteLock(compareAndSet);
    },

    async createQueuedInput(input) {
      assertNonEmpty(input.inputId, "inputId");
      assertNonEmpty(input.clientUserMessageId, "clientUserMessageId");
      assertNonEmpty(input.runtimeId, "runtimeId");
      assertNonEmpty(input.threadId, "threadId");
      const create = db.transaction(async (transaction) => {
        const idempotent = await getQueuedInputByClientUserMessageId(
          input.clientUserMessageId,
          transaction,
        );
        if (idempotent) {
          return idempotent;
        }

        const conflictingInput = await getQueuedInput(input.inputId, transaction);
        if (conflictingInput) {
          throw new Error(
            `Queued input ${input.inputId} already belongs to client message ${conflictingInput.clientUserMessageId}`,
          );
        }

        const createdAt = input.createdAt ?? Date.now();
        const updatedAt = input.updatedAt ?? createdAt;
        await transaction
          .prepare(
            `INSERT INTO queued_inputs (
               input_id,
               client_user_message_id,
               runtime_id,
               thread_id,
               turn_id,
               origin_client_id,
               payload,
               accepted_as,
               status,
               result,
               error,
               created_at,
               updated_at
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.inputId,
            input.clientUserMessageId,
            input.runtimeId,
            input.threadId,
            input.turnId ?? null,
            input.originClientId ?? null,
            serializeJson(input.payload),
            input.acceptedAs,
            input.status,
            input.result === undefined ? null : serializeJson(input.result),
            input.error ?? null,
            createdAt,
            updatedAt,
          );

        const queuedInput = await getQueuedInput(input.inputId, transaction);
        if (!queuedInput) {
          throw new Error(`Failed to persist queued input ${input.inputId}`);
        }
        return queuedInput;
      });
      return withWriteLock(create);
    },

    async deleteQueuedInput(inputId) {
      const deleteInput = db.transaction(async (transaction) => {
        const result = await transaction
          .prepare("DELETE FROM queued_inputs WHERE input_id = ?")
          .run(inputId);
        return Number(result.rowsAffected) === 1;
      });
      return withWriteLock(deleteInput);
    },

    getQueuedInput,
    getQueuedInputByClientUserMessageId,

    async getThreadRuntimeOwner(threadId) {
      const row = await db
        .prepare(
          `SELECT thread_id AS threadId,
                  runtime_id AS runtimeId,
                  owner,
                  created_at AS createdAt,
                  updated_at AS updatedAt
           FROM thread_runtime_owners
           WHERE thread_id = ?`,
        )
        .get(threadId);
      return row ? parseThreadRuntimeOwner(row) : undefined;
    },

    async latestDesktopCanary(status) {
      const args: InValue[] = [];
      const where = status ? "WHERE status = ?" : "";
      if (status) {
        args.push(status);
      }
      const row = await db
        .prepare(
          `SELECT ${desktopCanaryColumns}
           FROM desktop_canaries
           ${where}
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1`,
        )
        .get(...args);
      return row ? parseDesktopCanary(row) : undefined;
    },

    eventReplayWindow,
    latestSeq,

    async listDesktopCanaries(options = {}) {
      const args: InValue[] = [];
      const where = options.status ? "WHERE status = ?" : "";
      if (options.status) {
        args.push(options.status);
      }
      args.push(normalizeLimit(options.limit, 50, 1_000));
      const rows = await db
        .prepare(
          `SELECT ${desktopCanaryColumns}
           FROM desktop_canaries
           ${where}
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(...args);
      return rows.map(parseDesktopCanary);
    },

    async listEventsAfter(afterSeq, options = {}) {
      const clauses = ["seq > ?"];
      const args: InValue[] = [normalizeSequence(afterSeq)];
      if (options.runtimeId !== undefined) {
        clauses.push("runtime_id = ?");
        args.push(options.runtimeId);
      }
      if (options.threadId !== undefined) {
        clauses.push("thread_id = ?");
        args.push(options.threadId);
      }
      if (options.throughSeq !== undefined) {
        clauses.push("seq <= ?");
        args.push(normalizeSequence(options.throughSeq));
      }
      args.push(normalizeLimit(options.limit, runtimeEventMaxRows, runtimeEventMaxRows));
      const rows = await db
        .prepare(
          `SELECT ${runtimeEventColumns}
           FROM runtime_events
           WHERE ${clauses.join(" AND ")}
           ORDER BY seq ASC
           LIMIT ?`,
        )
        .all(...args);
      return rows.map(parseRuntimeEvent);
    },

    async listQueuedInputs(options = {}) {
      const clauses: string[] = [];
      const args: InValue[] = [];
      if (options.threadId !== undefined) {
        clauses.push("thread_id = ?");
        args.push(options.threadId);
      }
      if (options.statuses !== undefined) {
        if (options.statuses.length === 0) {
          return [];
        }
        clauses.push(`status IN (${options.statuses.map(() => "?").join(", ")})`);
        args.push(...options.statuses);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      args.push(normalizeLimit(options.limit, 100, 1_000));
      const rows = await db
        .prepare(
          `SELECT ${queuedInputColumns}
           FROM queued_inputs
           ${where}
           ORDER BY created_at ASC, rowid ASC
           LIMIT ?`,
        )
        .all(...args);
      return rows.map(parseQueuedInput);
    },

    async pruneEvents(options = {}) {
      const now = options.now ?? Date.now();
      const maxAgeMs = normalizeNonNegativeInteger(
        options.maxAgeMs ?? runtimeEventRetentionMs,
        "maxAgeMs",
      );
      const maxEvents = normalizeNonNegativeInteger(
        options.maxEvents ?? runtimeEventMaxRows,
        "maxEvents",
      );
      const prune = db.transaction((transaction) =>
        pruneRuntimeEvents(transaction, { maxAgeMs, maxEvents, now }),
      );
      return withWriteLock(prune);
    },

    async recordDesktopCanary(input) {
      const canaryId = input.canaryId ?? randomUUID();
      const record = db.transaction(async (transaction) => {
        const existing = await getDesktopCanary(canaryId, transaction);
        if (existing) {
          return existing;
        }

        await transaction
          .prepare(
            `INSERT INTO desktop_canaries (
               canary_id,
               app_build,
               app_version,
               daemon_version,
               protocol_fingerprint,
               provider_fingerprint,
               codex_home,
               status,
               failure_reason,
               details,
               created_at
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            canaryId,
            input.appBuild ?? null,
            input.appVersion,
            input.daemonVersion,
            input.protocolFingerprint,
            input.providerFingerprint,
            input.codexHome,
            input.status,
            input.failureReason ?? null,
            input.details === undefined ? null : serializeJson(input.details),
            input.createdAt ?? Date.now(),
          );

        const canary = await getDesktopCanary(canaryId, transaction);
        if (!canary) {
          throw new Error(`Failed to persist desktop canary ${canaryId}`);
        }
        return canary;
      });
      return withWriteLock(record);
    },

    async updateQueuedInput(inputId, patch, now = Date.now()) {
      const update = db.transaction(async (transaction) => {
        const { args, assignments } = queuedInputPatchAssignments(patch);
        assignments.push("updated_at = ?");
        args.push(now, inputId);
        const result = await transaction
          .prepare(
            `UPDATE queued_inputs
             SET ${assignments.join(", ")}
             WHERE input_id = ?`,
          )
          .run(...args);
        if (Number(result.rowsAffected) !== 1) {
          return undefined;
        }
        return getQueuedInput(inputId, transaction);
      });
      return withWriteLock(update);
    },

    async upsertThreadRuntimeOwner(input, now = Date.now()) {
      assertNonEmpty(input.threadId, "threadId");
      assertNonEmpty(input.runtimeId, "runtimeId");
      const upsert = db.transaction(async (transaction) => {
        await transaction
          .prepare(
            `INSERT INTO thread_runtime_owners (
               thread_id,
               runtime_id,
               owner,
               created_at,
               updated_at
             )
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(thread_id) DO UPDATE SET
               runtime_id = excluded.runtime_id,
               owner = excluded.owner,
               updated_at = excluded.updated_at`,
          )
          .run(input.threadId, input.runtimeId, input.owner, now, now);
        const row = await transaction
          .prepare(
            `SELECT thread_id AS threadId,
                    runtime_id AS runtimeId,
                    owner,
                    created_at AS createdAt,
                    updated_at AS updatedAt
             FROM thread_runtime_owners
             WHERE thread_id = ?`,
          )
          .get(input.threadId);
        if (!row) {
          throw new Error(`Failed to persist runtime owner for thread ${input.threadId}`);
        }
        return parseThreadRuntimeOwner(row);
      });
      return withWriteLock(upsert);
    },
  };
}

function queuedInputPatchAssignments(patch: QueuedInputPatch) {
  const assignments: string[] = [];
  const args: InValue[] = [];
  appendPatch(assignments, args, patch, "acceptedAs", "accepted_as");
  appendPatch(assignments, args, patch, "runtimeId", "runtime_id");
  appendPatch(assignments, args, patch, "threadId", "thread_id");
  appendPatch(assignments, args, patch, "turnId", "turn_id");
  appendPatch(assignments, args, patch, "originClientId", "origin_client_id");
  if (hasOwn(patch, "payload")) {
    assignments.push("payload = ?");
    args.push(serializeJson(patch.payload as JsonValue));
  }
  appendPatch(assignments, args, patch, "status", "status");
  if (hasOwn(patch, "result")) {
    assignments.push("result = ?");
    args.push(patch.result === null ? null : serializeJson(patch.result as JsonValue));
  }
  appendPatch(assignments, args, patch, "error", "error");
  return { args, assignments };
}

function appendPatch<Key extends keyof QueuedInputPatch>(
  assignments: string[],
  args: InValue[],
  patch: QueuedInputPatch,
  key: Key,
  column: string,
) {
  if (!hasOwn(patch, key)) {
    return;
  }
  const value = patch[key];
  args.push(value === undefined ? null : (value as InValue));
  assignments.push(`${column} = ?`);
}

function hasOwn(object: object, key: PropertyKey) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function parseRuntimeEvent(row: Row): RuntimeEvent {
  return {
    createdAt: Number(row.createdAt),
    eventId: String(row.eventId),
    itemId: optionalString(row.itemId),
    occurredAt: Number(row.occurredAt),
    originClientId: optionalString(row.originClientId),
    payload: parseJson(row.payload),
    runtimeId: String(row.runtimeId),
    seq: Number(row.seq),
    threadId: optionalString(row.threadId),
    turnId: optionalString(row.turnId),
    type: String(row.type),
  };
}

function parseThreadRuntimeOwner(row: Row): ThreadRuntimeOwner {
  return {
    createdAt: Number(row.createdAt),
    owner: String(row.owner) as ThreadRuntimeOwnerKind,
    runtimeId: String(row.runtimeId),
    threadId: String(row.threadId),
    updatedAt: Number(row.updatedAt),
  };
}

function parseQueuedInput(row: Row): QueuedInput {
  return {
    acceptedAs: String(row.acceptedAs) as QueuedInputAcceptedAs,
    clientUserMessageId: String(row.clientUserMessageId),
    createdAt: Number(row.createdAt),
    error: optionalString(row.error),
    inputId: String(row.inputId),
    originClientId: optionalString(row.originClientId),
    payload: parseJson(row.payload),
    result: row.result === null ? undefined : parseJson(row.result),
    runtimeId: String(row.runtimeId),
    status: String(row.status) as QueuedInputStatus,
    threadId: String(row.threadId),
    turnId: optionalString(row.turnId),
    updatedAt: Number(row.updatedAt),
  };
}

function parseDesktopCanary(row: Row): DesktopCanary {
  return {
    appBuild: optionalString(row.appBuild),
    appVersion: String(row.appVersion),
    canaryId: String(row.canaryId),
    codexHome: String(row.codexHome),
    createdAt: Number(row.createdAt),
    daemonVersion: String(row.daemonVersion),
    details: row.details === null ? undefined : parseJson(row.details),
    failureReason: optionalString(row.failureReason),
    protocolFingerprint: String(row.protocolFingerprint),
    providerFingerprint: String(row.providerFingerprint),
    status: String(row.status) as DesktopCanaryStatus,
  };
}

function parseJson(value: unknown): JsonValue {
  if (typeof value !== "string") {
    throw new Error("Persisted JSON value is not text");
  }
  return JSON.parse(value) as JsonValue;
}

function serializeJson(value: JsonValue): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new Error("Value is not JSON serializable");
  }
  return serialized;
}

function optionalString(value: unknown) {
  return typeof value === "string" ? value : undefined;
}

function normalizeSequence(value: number) {
  return normalizeNonNegativeInteger(value, "afterSeq");
}

function normalizeLimit(value: number | undefined, fallback: number, maximum: number) {
  if (value === undefined) {
    return fallback;
  }
  const normalized = normalizeNonNegativeInteger(value, "limit");
  return Math.min(normalized, maximum);
}

function normalizeNonNegativeInteger(value: number, name: string) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative safe integer`);
  }
  return value;
}

function normalizePositiveInteger(value: number, name: string) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive safe integer`);
  }
  return value;
}

function assertNonEmpty(value: string, name: string) {
  if (!value.trim()) {
    throw new Error(`${name} must not be empty`);
  }
}

function createExclusiveLock() {
  let tail = Promise.resolve();

  return async function withLock<T>(callback: () => Promise<T>) {
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await callback();
    } finally {
      release();
    }
  };
}
