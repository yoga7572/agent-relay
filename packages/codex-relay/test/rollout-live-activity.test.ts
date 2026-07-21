import { describe, expect, it } from "vitest";

import { rolloutLiveActivityFromRecords, withRolloutActiveTurn } from "../src/rollout-history.js";

describe("rollout live activity", () => {
  const startedAt = "2026-07-21T07:42:44.987Z";
  const runningRecords = [
    {
      timestamp: startedAt,
      type: "event_msg",
      payload: { type: "user_message", message: "Run the verification" },
    },
    {
      timestamp: "2026-07-21T07:43:00.000Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        call_id: "command-1",
        name: "exec",
        input:
          'const r = await tools.exec_command({cmd:"cd /workspace && pnpm test",workdir:"/workspace"});',
      },
    },
    {
      timestamp: "2026-07-21T07:43:10.000Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        call_id: "command-1",
        output: "Script running with cell ID 42\nWall time 10.0 seconds",
      },
    },
  ];

  it("surfaces an unfinished desktop command as a streaming mobile message", () => {
    const activity = rolloutLiveActivityFromRecords("thread-1", runningRecords, "/workspace");

    expect(activity.startedAt).toBe(startedAt);
    expect(activity.messages).toMatchObject([
      {
        kind: "commandExecution",
        content: "cd . && pnpm test",
        state: "streaming",
        details: { rolloutLive: true, status: "inProgress" },
      },
    ]);
  });

  it("clears the running command after its yielded process completes", () => {
    const activity = rolloutLiveActivityFromRecords(
      "thread-1",
      [
        ...runningRecords,
        {
          timestamp: "2026-07-21T07:43:11.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "wait-1",
            name: "wait",
            arguments: '{"cell_id":"42","yield_time_ms":30000}',
          },
        },
        {
          timestamp: "2026-07-21T07:43:20.000Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "wait-1",
            output: [{ type: "input_text", text: "Script completed\nWall time 19.0 seconds" }],
          },
        },
      ],
      "/workspace",
    );

    expect(activity.startedAt).toBe(startedAt);
    expect(activity.messages).toEqual([]);
  });

  it("does not mark a completed desktop turn as active", () => {
    const activity = rolloutLiveActivityFromRecords("thread-1", [
      ...runningRecords,
      {
        timestamp: "2026-07-21T07:44:00.000Z",
        type: "event_msg",
        payload: { type: "task_complete" },
      },
    ]);

    expect(activity).toEqual({ messages: [], startedAt: undefined });
  });

  it("marks an independently running desktop turn for mobile presence", () => {
    const thread = withRolloutActiveTurn(
      {
        id: "thread-1",
        title: "Desktop task",
        createdAt: startedAt,
        updatedAt: startedAt,
        state: "idle",
        messageCount: 1,
      },
      startedAt,
    );

    expect(thread).toMatchObject({
      activeTurnOrigin: "external",
      lastActivityAt: startedAt,
      state: "running",
    });
  });
});
