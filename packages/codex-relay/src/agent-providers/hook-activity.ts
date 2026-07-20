import { relayDebugLog } from "../debug-log.js";
import type { ProviderHookEvent } from "./types.js";

/** Hook-reported "running" decays after this long without a stop event. */
const HOOK_ACTIVITY_TTL_MS = 30 * 60 * 1000;

type HookActivityEntry = {
  running: boolean;
  transcriptPath?: string;
  updatedAt: number;
  /** Recent thought texts reported by the editor, newest last. */
  thoughts: string[];
};

const MAX_TRACKED_THOUGHTS = 16;

/**
 * Shared editor-hook liveness tracker used by providers (Cursor hooks.json,
 * Claude Code settings hooks). Tracks per-conversation running state with a
 * TTL guard against missed stop events, caches editor-reported transcript
 * paths, and pokes active mirrors so appended output surfaces immediately.
 */
export class HookActivityTracker {
  private readonly activity = new Map<string, HookActivityEntry>();
  private readonly pokes = new Map<string, Set<() => void>>();

  constructor(
    private readonly options: {
      provider: string;
      /** Event names that mean the editor agent loop is actively working. */
      runningEvents: ReadonlySet<string>;
      /** Event names that mean the turn/session ended. */
      idleEvents: ReadonlySet<string>;
      /** Event names whose text payload is a completed thought block. */
      thoughtEvents?: ReadonlySet<string>;
    },
  ) {}

  notify(event: ProviderHookEvent): void {
    const nativeId = event.nativeThreadId;
    if (!/^[A-Za-z0-9._-]+$/.test(nativeId)) {
      return;
    }
    const transcriptPath =
      event.transcriptPath?.startsWith("/") && event.transcriptPath.endsWith(".jsonl")
        ? event.transcriptPath
        : undefined;
    const previous = this.activity.get(nativeId);
    const running = this.options.idleEvents.has(event.hookEventName)
      ? false
      : this.options.runningEvents.has(event.hookEventName)
        ? true
        : (previous?.running ?? false);
    const thoughts = previous?.thoughts ?? [];
    if (this.options.thoughtEvents?.has(event.hookEventName) && event.text?.trim()) {
      thoughts.push(event.text.trim());
      if (thoughts.length > MAX_TRACKED_THOUGHTS) {
        thoughts.splice(0, thoughts.length - MAX_TRACKED_THOUGHTS);
      }
    }
    this.activity.set(nativeId, {
      running,
      transcriptPath: transcriptPath ?? previous?.transcriptPath,
      updatedAt: Date.now(),
      thoughts,
    });
    for (const poke of this.pokes.get(nativeId) ?? []) {
      poke();
    }
    relayDebugLog(`agent_provider.${this.options.provider}.hook_event`, {
      hookEventName: event.hookEventName,
      nativeThreadId: nativeId,
      running,
    });
  }

  isRunning(nativeThreadId: string): boolean {
    const entry = this.activity.get(nativeThreadId);
    if (!entry?.running) {
      return false;
    }
    return Date.now() - entry.updatedAt <= HOOK_ACTIVITY_TTL_MS;
  }

  transcriptPath(nativeThreadId: string): string | undefined {
    return this.activity.get(nativeThreadId)?.transcriptPath;
  }

  /** Recent completed thought texts reported by the editor, newest last. */
  thoughts(nativeThreadId: string): readonly string[] {
    return this.activity.get(nativeThreadId)?.thoughts ?? [];
  }

  /** Conversations known only through hooks (e.g. transcripts outside scan roots). */
  entries(): Array<{ nativeThreadId: string; transcriptPath?: string; updatedAt: number }> {
    return [...this.activity.entries()].map(([nativeThreadId, entry]) => ({
      nativeThreadId,
      transcriptPath: entry.transcriptPath,
      updatedAt: entry.updatedAt,
    }));
  }

  registerPoke(nativeThreadId: string, poke: () => void): () => void {
    const pokes = this.pokes.get(nativeThreadId) ?? new Set<() => void>();
    pokes.add(poke);
    this.pokes.set(nativeThreadId, pokes);
    return () => {
      pokes.delete(poke);
      if (pokes.size === 0) {
        this.pokes.delete(nativeThreadId);
      }
    };
  }
}
