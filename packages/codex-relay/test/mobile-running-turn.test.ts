import type { ChatMessage } from "../src/api-schema.js";
import { describe, expect, it } from "vitest";

import {
  formatRunningElapsed,
  isRunningCommandMessage,
  runningTurnStartedAt,
} from "../../../apps/mobile/src/lib/running-turn.js";

describe("mobile running turn status", () => {
  it("uses the latest user message as the active turn start", () => {
    const messages = [
      message("user-old", "user", "2026-07-21T07:00:00.000Z"),
      message("assistant-old", "assistant", "2026-07-21T07:01:00.000Z"),
      message("user-current", "user", "2026-07-21T07:42:44.000Z"),
      message("command-current", "tool", "2026-07-21T07:55:00.000Z", {
        kind: "commandExecution",
        state: "streaming",
      }),
    ];

    expect(runningTurnStartedAt(messages)).toBe("2026-07-21T07:42:44.000Z");
    expect(
      formatRunningElapsed("2026-07-21T07:42:44.000Z", Date.parse("2026-07-21T07:55:50Z")),
    ).toBe("Working 13m");
  });

  it("recognizes both streaming and protocol running command states", () => {
    expect(
      isRunningCommandMessage(
        message("streaming", "tool", "2026-07-21T07:00:00.000Z", {
          kind: "commandExecution",
          state: "streaming",
        }),
      ),
    ).toBe(true);
    expect(
      isRunningCommandMessage(
        message("protocol", "tool", "2026-07-21T07:00:00.000Z", {
          details: { status: "inProgress" },
          kind: "commandExecution",
        }),
      ),
    ).toBe(true);
    expect(
      isRunningCommandMessage(
        message("completed", "tool", "2026-07-21T07:00:00.000Z", {
          details: { status: "completed" },
          kind: "commandExecution",
          state: "completed",
        }),
      ),
    ).toBe(false);
  });
});

function message(
  id: string,
  role: ChatMessage["role"],
  createdAt: string,
  overrides: Partial<ChatMessage> = {},
): ChatMessage {
  return {
    id,
    threadId: "thread-running",
    role,
    kind: "chat",
    content: id,
    createdAt,
    ...overrides,
  };
}
