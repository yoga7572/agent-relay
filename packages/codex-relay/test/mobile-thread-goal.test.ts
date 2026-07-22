import { describe, expect, it } from "vitest";
import type { ThreadGoalStatus } from "../src/api-schema.js";

import {
  formatThreadGoalUsage,
  threadGoalStatusLabel,
  validateThreadGoalDraft,
} from "../../../apps/mobile/src/lib/thread-goal.js";

describe("mobile thread goal", () => {
  it("validates optional token budgets and detects objective or budget changes", () => {
    const current = { objective: "Ship mobile sync", tokenBudget: 4_000 };

    expect(validateThreadGoalDraft(current, " Ship mobile sync ", "4000")).toMatchObject({
      changed: false,
      objective: "Ship mobile sync",
      tokenBudget: 4_000,
      valid: true,
    });
    expect(validateThreadGoalDraft(current, "Ship mobile sync", "8000")).toMatchObject({
      changed: true,
      tokenBudget: 8_000,
      valid: true,
    });
    expect(validateThreadGoalDraft(current, "Ship mobile sync", "")).toMatchObject({
      changed: true,
      tokenBudget: null,
      valid: true,
    });
    expect(validateThreadGoalDraft(current, "Ship mobile sync", "1.5")).toEqual({
      field: "tokenBudget",
      message: "Token budget must be a positive whole number.",
      valid: false,
    });
  });

  it("shows full goal status, elapsed time, and token usage", () => {
    expect(
      formatThreadGoalUsage({
        createdAt: "2026-07-22T00:00:00.000Z",
        objective: "Ship mobile sync",
        status: "active",
        threadId: "thread-goal",
        timeUsedSeconds: 3_661,
        tokenBudget: 12_000,
        tokensUsed: 1_234,
        updatedAt: "2026-07-22T01:01:01.000Z",
      }),
    ).toBe("1,234 / 12,000 tokens · 1h 1m 1s");
    expect(
      formatThreadGoalUsage({
        createdAt: "2026-07-22T00:00:00.000Z",
        objective: "Ship mobile sync",
        status: "paused",
        threadId: "thread-goal",
        timeUsedSeconds: 12,
        tokenBudget: null,
        tokensUsed: 9,
        updatedAt: "2026-07-22T00:00:12.000Z",
      }),
    ).toBe("9 tokens · no budget · 12s");
    expect(
      ["active", "paused", "complete", "blocked", "usageLimited", "budgetLimited"].map((status) =>
        threadGoalStatusLabel(status as ThreadGoalStatus),
      ),
    ).toEqual(["Active", "Paused", "Complete", "Blocked", "Usage limited", "Budget limited"]);
  });
});
