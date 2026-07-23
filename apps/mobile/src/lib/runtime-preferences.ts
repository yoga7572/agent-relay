import type { RuntimePreferences, ThreadSummary } from "codex-relay/api-schema";

export function runtimePreferencesForWorkspace(
  pending: RuntimePreferences | undefined,
  fallback: RuntimePreferences,
): RuntimePreferences {
  return pending ?? fallback;
}

export function runtimePreferencesForThread(
  thread: ThreadSummary | undefined,
  workspacePreferences: RuntimePreferences,
): RuntimePreferences {
  if (thread?.runtimeOwner !== "desktop" && thread?.runtimeOwner !== "shared") {
    return workspacePreferences;
  }
  return {
    ...workspacePreferences,
    ...(thread.model ? { model: thread.model } : {}),
    ...(thread.reasoningEffort ? { reasoningEffort: thread.reasoningEffort } : {}),
    ...(thread.runtimeMode ? { runtimeMode: thread.runtimeMode } : {}),
    ...(thread.serviceTier ? { serviceTier: thread.serviceTier } : {}),
  };
}
