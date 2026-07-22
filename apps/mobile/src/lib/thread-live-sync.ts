import type { ThreadSummary } from "codex-relay/api-schema";

export type ThreadLiveSyncLabel = "Degraded" | "Live" | "Read-only" | "Reconnecting";
export type ThreadLiveSyncSendAction = "allow" | "block";

export type ThreadLiveSyncPresentation = {
  blockReason?: string;
  desktopNotice?: string;
  label: ThreadLiveSyncLabel;
  sendAction: ThreadLiveSyncSendAction;
};

export function threadLiveSyncPresentation(
  thread: ThreadSummary | undefined,
  hasActiveThread = Boolean(thread),
): ThreadLiveSyncPresentation {
  if (hasActiveThread && !thread) {
    return {
      blockReason: "Loading this task's live-sync state. Wait for it to reconnect before sending.",
      label: "Reconnecting",
      sendAction: "block",
    };
  }

  const status = resolvedLiveSyncStatus(thread);
  const desktopNotice = isRelayPrivate(thread)
    ? "Relay-private task: updates here are not synced live with Codex Desktop."
    : undefined;

  if (status === "read_only") {
    return {
      blockReason:
        thread?.degradedReason ??
        "This task is read-only on mobile because its runtime is owned by Codex Desktop.",
      label: "Read-only",
      sendAction: "block",
      desktopNotice,
    };
  }
  if (status === "reconnecting") {
    return {
      blockReason:
        thread?.degradedReason ??
        "Reconnecting to the shared runtime. Wait until this task is Live before sending.",
      label: "Reconnecting",
      sendAction: "block",
      desktopNotice,
    };
  }
  if (status === "degraded") {
    return {
      blockReason:
        thread?.degradedReason ??
        "Live sync is degraded. Sending is disabled to avoid creating a divergent turn.",
      label: "Degraded",
      sendAction: "block",
      desktopNotice,
    };
  }
  return {
    label: "Live",
    sendAction: "allow",
    desktopNotice,
  };
}

function resolvedLiveSyncStatus(thread: ThreadSummary | undefined) {
  if (thread?.liveSyncStatus) {
    return thread.liveSyncStatus;
  }
  switch (thread?.syncRuntimeMode) {
    case "desktop_private":
      return "read_only" as const;
    case "degraded":
      return "degraded" as const;
    case "relay_private":
    case "shared_live":
      return "live" as const;
  }
  return thread?.runtimeOwner === "desktop" ? ("read_only" as const) : ("live" as const);
}

function isRelayPrivate(thread: ThreadSummary | undefined) {
  return (
    thread?.syncRuntimeMode === "relay_private" ||
    (!thread?.syncRuntimeMode && thread?.runtimeOwner === "relay")
  );
}
