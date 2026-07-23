import type { AppServerNotification, AppServerThread, CodexAppServerClient } from "./app-server.js";

export type AppServerThreadSubscriptionLease = {
  release(): void;
};

type SubscriptionClient = Pick<CodexAppServerClient, "resumeThread"> &
  Partial<
    Pick<
      CodexAppServerClient,
      "isConnected" | "onConnectionStateChange" | "onNotification" | "unsubscribeThread"
    >
  >;

type SubscriptionEntry = {
  active: boolean;
  activityRevision: number;
  closing?: Promise<void>;
  pending?: Promise<void>;
  refCount: number;
  subscribed: boolean;
  timer?: ReturnType<typeof setTimeout>;
  threadId: string;
};

export type AppServerThreadSubscriptionManagerOptions = {
  appServer: SubscriptionClient;
  onError?: (error: unknown, threadId: string) => void;
  retentionMs?: number;
};

/**
 * Keeps the Relay app-server connection joined to threads viewed by mobile.
 * app-server routes turn/item events only to connections that started or
 * resumed a thread, so thread/read alone is not enough for live mirroring.
 */
export class AppServerThreadSubscriptionManager {
  private readonly appServer: SubscriptionClient;
  private disposed = false;
  private readonly entries = new Map<string, SubscriptionEntry>();
  private readonly onError?: (error: unknown, threadId: string) => void;
  private readonly removeConnectionListener?: () => void;
  private readonly removeNotificationListener?: () => void;
  private readonly retentionMs: number;

  constructor(options: AppServerThreadSubscriptionManagerOptions) {
    if (!Number.isFinite(options.retentionMs ?? 30_000) || (options.retentionMs ?? 30_000) < 0) {
      throw new Error("retentionMs must be a non-negative finite number.");
    }
    this.appServer = options.appServer;
    this.onError = options.onError;
    this.retentionMs = options.retentionMs ?? 30_000;
    this.removeConnectionListener = this.appServer.onConnectionStateChange?.((connected) => {
      if (!connected) {
        for (const entry of this.entries.values()) {
          entry.subscribed = false;
        }
        return;
      }
      for (const entry of this.entries.values()) {
        void this.restore(entry);
      }
    });
    this.removeNotificationListener = this.appServer.onNotification?.((notification) => {
      this.observeThreadActivity(notification);
    });
  }

  async acquire(threadId: string): Promise<AppServerThreadSubscriptionLease> {
    const entry = this.entry(threadId);
    entry.refCount += 1;
    this.clearRetirement(entry);
    try {
      await this.ensureSubscribed(entry);
    } catch (error) {
      entry.refCount -= 1;
      this.scheduleRetirement(entry);
      throw error;
    }

    let released = false;
    return {
      release: () => {
        if (released) {
          return;
        }
        released = true;
        entry.refCount = Math.max(0, entry.refCount - 1);
        this.scheduleRetirement(entry);
      },
    };
  }

  /** Bridges the detail-snapshot to SSE-attach gap without holding an unbounded lease. */
  async prewarm(threadId: string) {
    const entry = this.entry(threadId);
    this.clearRetirement(entry);
    try {
      await this.ensureSubscribed(entry);
    } finally {
      this.scheduleRetirement(entry);
    }
  }

  dispose() {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.removeConnectionListener?.();
    this.removeNotificationListener?.();
    for (const entry of this.entries.values()) {
      this.clearRetirement(entry);
    }
    this.entries.clear();
  }

  private entry(threadId: string) {
    if (this.disposed) {
      throw new Error("App-server thread subscription manager is disposed.");
    }
    const normalized = threadId.trim();
    if (!normalized) {
      throw new Error("threadId must not be empty.");
    }
    let entry = this.entries.get(normalized);
    if (!entry) {
      entry = {
        active: false,
        activityRevision: 0,
        refCount: 0,
        subscribed: false,
        threadId: normalized,
      };
      this.entries.set(normalized, entry);
    }
    return entry;
  }

  private async ensureSubscribed(entry: SubscriptionEntry) {
    if (entry.closing) {
      await entry.closing;
    }
    if (this.disposed || this.entries.get(entry.threadId) !== entry) {
      throw new Error(`Thread subscription ${entry.threadId} is no longer active.`);
    }
    if (entry.subscribed) {
      return;
    }
    if (!entry.pending) {
      const activityRevision = entry.activityRevision;
      const pending = this.appServer
        .resumeThread({ excludeTurns: true, threadId: entry.threadId })
        .then((thread) => {
          if (!this.disposed && this.entries.get(entry.threadId) === entry) {
            entry.subscribed = true;
            if (entry.activityRevision === activityRevision) {
              entry.active = isActiveThread(thread);
            }
          }
        })
        .finally(() => {
          if (entry.pending === pending) {
            entry.pending = undefined;
          }
        });
      entry.pending = pending;
    }
    await entry.pending;
  }

  private async restore(entry: SubscriptionEntry) {
    try {
      await entry.pending?.catch(() => undefined);
      if (!this.disposed && this.entries.get(entry.threadId) === entry) {
        await this.ensureSubscribed(entry);
        this.scheduleRetirement(entry);
      }
    } catch (error) {
      this.onError?.(error, entry.threadId);
    }
  }

  private scheduleRetirement(entry: SubscriptionEntry) {
    if (this.disposed || entry.active || entry.refCount > 0 || entry.timer) {
      return;
    }
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      void this.retire(entry);
    }, this.retentionMs);
  }

  private clearRetirement(entry: SubscriptionEntry) {
    if (!entry.timer) {
      return;
    }
    clearTimeout(entry.timer);
    entry.timer = undefined;
  }

  private async retire(entry: SubscriptionEntry) {
    try {
      await entry.pending;
    } catch (error) {
      this.onError?.(error, entry.threadId);
    }
    if (
      this.disposed ||
      entry.active ||
      entry.refCount > 0 ||
      entry.closing ||
      this.entries.get(entry.threadId) !== entry
    ) {
      return;
    }
    const wasSubscribed = entry.subscribed;
    entry.subscribed = false;
    const closing = (async () => {
      try {
        if (
          wasSubscribed &&
          this.appServer.unsubscribeThread &&
          this.appServer.isConnected?.() !== false
        ) {
          await this.appServer.unsubscribeThread(entry.threadId);
        }
      } catch (error) {
        this.onError?.(error, entry.threadId);
      }
    })();
    entry.closing = closing;
    await closing;
    if (entry.closing === closing) {
      entry.closing = undefined;
    }
    if (this.entries.get(entry.threadId) !== entry) {
      return;
    }
    if (entry.active || entry.refCount > 0) {
      void this.restore(entry);
      return;
    }
    this.entries.delete(entry.threadId);
  }

  private observeThreadActivity(notification: AppServerNotification) {
    const update = threadActivityUpdate(notification);
    if (!update) {
      return;
    }
    const entry = this.entries.get(update.threadId);
    if (!entry) {
      return;
    }
    entry.activityRevision += 1;
    entry.active = update.active;
    if (update.active) {
      this.clearRetirement(entry);
      return;
    }
    this.scheduleRetirement(entry);
  }
}

function isActiveThread(thread: AppServerThread) {
  return statusType(thread.status) === "active";
}

function threadActivityUpdate(
  notification: AppServerNotification,
): { active: boolean; threadId: string } | undefined {
  const params = recordValue(notification.params);
  const threadId = stringValue(params?.threadId);
  if (!threadId) {
    return undefined;
  }
  if (notification.method === "thread/status/changed") {
    const type = statusType(params?.status);
    return type ? { active: type === "active", threadId } : undefined;
  }
  if (TERMINAL_TURN_METHODS.has(notification.method)) {
    return { active: false, threadId };
  }
  if (notification.method === "turn/started") {
    return { active: true, threadId };
  }
  return undefined;
}

const TERMINAL_TURN_METHODS = new Set([
  "turn/aborted",
  "turn/cancelled",
  "turn/completed",
  "turn/failed",
  "turn/returned",
]);

function statusType(value: unknown) {
  return stringValue(recordValue(value)?.type);
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown) {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
