import { describe, expect, it, vi } from "vitest";

import type {
  AppServerThread,
  AppServerTurn,
  AppServerTurnStartParams,
} from "../src/app-server.js";
import { startAppServerTurn } from "../src/app-server-runs.js";
import {
  inheritExistingAppServerThreadSettings,
  withRuntimePreferences,
} from "../src/run-options.js";
import type { RuntimeOptionSubset } from "../src/thread-store.js";

describe("existing app-server thread run options", () => {
  it("strips mobile workspace overrides from every existing app-server task", () => {
    const request: RuntimeOptionSubset & { prompt: string } = {
      collaborationMode: "default",
      prompt: "Continue",
    };
    const options = inheritExistingAppServerThreadSettings(
      withRuntimePreferences(
        { model: "workspace-model", reasoningEffort: "medium", runtimeMode: "auto" },
        request,
      ),
      true,
    );

    expect(options).toMatchObject({ inheritThreadSettings: true, prompt: "Continue" });
    expect(options.model).toBeUndefined();
    expect(options.reasoningEffort).toBeUndefined();
    expect(options.runtimeMode).toBeUndefined();
    expect(options.collaborationMode).toBeUndefined();
  });

  it("keeps runtime preferences for a legacy SDK task without app-server", () => {
    const request: RuntimeOptionSubset & { prompt: string } = { prompt: "Continue" };
    const options = inheritExistingAppServerThreadSettings(
      withRuntimePreferences(
        { model: "workspace-model", reasoningEffort: "medium", runtimeMode: "auto" },
        request,
      ),
      false,
    );

    expect(options).toMatchObject({
      model: "workspace-model",
      prompt: "Continue",
      reasoningEffort: "medium",
      runtimeMode: "auto",
    });
    expect(options.inheritThreadSettings).toBeUndefined();
  });

  it("omits sticky settings when continuing an existing app-server task", async () => {
    const startTurn = vi.fn<(params: AppServerTurnStartParams) => Promise<AppServerTurn>>(
      async () => ({
        id: "turn-1",
        items: [],
        status: "inProgress",
        startedAt: null,
        completedAt: null,
      }),
    );
    const appServer = {
      readThread: vi.fn<() => Promise<AppServerThread>>(async () => ({
        id: "thread-1",
        preview: "Continue",
        createdAt: 0,
        updatedAt: 0,
        status: { type: "idle" },
        cwd: "/workspace",
        source: "vscode",
        modelProvider: "proxy",
        name: "Shared task",
        turns: [],
      })),
      startTurn,
    };

    await startAppServerTurn(appServer as never, "thread-1", {
      attachments: [],
      id: "input-1",
      prompt: "Continue",
      runOptions: { inheritThreadSettings: true },
      skills: [],
      workspacePath: "/workspace",
    });

    const serialized = JSON.parse(JSON.stringify(startTurn.mock.calls[0]?.[0]));
    expect(serialized).toEqual({
      cwd: "/workspace",
      input: [{ type: "text", text: "Continue", text_elements: [] }],
      threadId: "thread-1",
    });
  });
});
