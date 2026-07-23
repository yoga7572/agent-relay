import { describe, expect, it, vi } from "vitest";

import type {
  AppServerThread,
  AppServerTurn,
  AppServerTurnStartParams,
} from "../src/app-server.js";
import { startAppServerTurn } from "../src/app-server-runs.js";
import { inheritSharedThreadSettings, withRuntimePreferences } from "../src/run-options.js";
import type { RuntimeOptionSubset } from "../src/thread-store.js";

describe("shared Desktop thread run options", () => {
  it("strips mobile workspace overrides from shared Desktop tasks", () => {
    const request: RuntimeOptionSubset & { prompt: string } = {
      collaborationMode: "default",
      prompt: "Continue",
    };
    const options = inheritSharedThreadSettings(
      withRuntimePreferences(
        { model: "workspace-model", reasoningEffort: "medium", runtimeMode: "auto" },
        request,
      ),
      { runtimeOwner: "shared" },
    );

    expect(options).toMatchObject({ inheritThreadSettings: true, prompt: "Continue" });
    expect(options.model).toBeUndefined();
    expect(options.reasoningEffort).toBeUndefined();
    expect(options.runtimeMode).toBeUndefined();
    expect(options.collaborationMode).toBeUndefined();
  });

  it("omits sticky app-server settings when starting a shared Desktop turn", async () => {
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
