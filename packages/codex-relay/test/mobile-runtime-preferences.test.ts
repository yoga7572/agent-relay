import { describe, expect, it } from "vitest";
import type { RuntimePreferences, ThreadSummary } from "../src/api-schema.js";

import {
  runtimePreferencesForThread,
  runtimePreferencesForWorkspace,
} from "../../../apps/mobile/src/lib/runtime-preferences.js";

describe("mobile runtime preferences", () => {
  it("uses pending workspace selections before global defaults", () => {
    const fallback: RuntimePreferences = {
      model: "global-model",
      serviceTier: "priority",
      reasoningEffort: "medium",
      runtimeMode: "default",
    };
    const pending: RuntimePreferences = {
      model: "pending-model",
      serviceTier: "priority",
      reasoningEffort: "high",
      runtimeMode: "full-access",
    };

    expect(runtimePreferencesForWorkspace(pending, fallback)).toEqual(pending);
  });

  it("uses global defaults when workspace has no override", () => {
    const fallback: RuntimePreferences = {
      model: "global-model",
      serviceTier: "priority",
      reasoningEffort: "medium",
      runtimeMode: "default",
    };

    expect(runtimePreferencesForWorkspace(undefined, fallback)).toEqual(fallback);
  });

  it("uses workspace preferences as one workspace-scoped selection", () => {
    const fallback: RuntimePreferences = {
      model: "global-model",
      serviceTier: "priority",
      reasoningEffort: "medium",
      runtimeMode: "default",
    };

    expect(runtimePreferencesForWorkspace({ runtimeMode: "auto" }, fallback)).toEqual({
      runtimeMode: "auto",
    });
  });

  it("uses workspace model and reasoning instead of stale thread-scoped values", () => {
    const fallback: RuntimePreferences = {
      model: "global-model",
      serviceTier: "priority",
      reasoningEffort: "medium",
      runtimeMode: "default",
    };
    const workspace: RuntimePreferences = {
      model: "workspace-model",
      serviceTier: "priority",
      reasoningEffort: "high",
      runtimeMode: "full-access",
    };

    expect(runtimePreferencesForWorkspace(workspace, fallback)).toEqual({
      model: "workspace-model",
      serviceTier: "priority",
      reasoningEffort: "high",
      runtimeMode: "full-access",
    });
  });

  it("shows shared Desktop thread settings instead of mobile workspace defaults", () => {
    const workspace: RuntimePreferences = {
      model: "workspace-model",
      reasoningEffort: "medium",
      runtimeMode: "auto",
    };
    const thread = {
      runtimeOwner: "shared",
      model: "gpt-5.6-sol",
      reasoningEffort: "ultra",
      runtimeMode: "full-access",
      serviceTier: "priority",
    } as ThreadSummary;

    expect(runtimePreferencesForThread(thread, workspace)).toEqual({
      model: "gpt-5.6-sol",
      reasoningEffort: "ultra",
      runtimeMode: "full-access",
      serviceTier: "priority",
    });
  });
});
