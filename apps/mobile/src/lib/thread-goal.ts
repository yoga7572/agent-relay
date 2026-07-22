import type { ThreadGoal } from "codex-relay/api-schema";

export type ThreadGoalDraftValidation =
  | {
      field: "objective" | "tokenBudget";
      message: string;
      valid: false;
    }
  | {
      changed: boolean;
      objective: string;
      tokenBudget: number | null;
      valid: true;
    };

export function validateThreadGoalDraft(
  goal: Pick<ThreadGoal, "objective" | "tokenBudget"> | null | undefined,
  objectiveDraft: string,
  tokenBudgetDraft: string,
): ThreadGoalDraftValidation {
  const objective = objectiveDraft.trim();
  if (!objective) {
    return { field: "objective", message: "Enter a goal objective.", valid: false };
  }

  const tokenBudgetText = tokenBudgetDraft.trim();
  const tokenBudget = tokenBudgetText ? Number(tokenBudgetText) : null;
  if (
    tokenBudgetText &&
    (!/^[1-9]\d*$/.test(tokenBudgetText) || !Number.isSafeInteger(tokenBudget))
  ) {
    return {
      field: "tokenBudget",
      message: "Token budget must be a positive whole number.",
      valid: false,
    };
  }

  return {
    changed: objective !== goal?.objective || tokenBudget !== (goal?.tokenBudget ?? null),
    objective,
    tokenBudget,
    valid: true,
  };
}

export function formatThreadGoalUsage(goal: ThreadGoal) {
  const tokensUsed = formatTokenCount(goal.tokensUsed);
  const tokenUsage = goal.tokenBudget
    ? `${tokensUsed} / ${formatTokenCount(goal.tokenBudget)} tokens`
    : `${tokensUsed} tokens · no budget`;
  return `${tokenUsage} · ${formatGoalElapsed(goal.timeUsedSeconds)}`;
}

export function threadGoalStatusLabel(status: ThreadGoal["status"]) {
  switch (status) {
    case "active":
      return "Active";
    case "paused":
      return "Paused";
    case "complete":
      return "Complete";
    case "blocked":
      return "Blocked";
    case "usageLimited":
      return "Usage limited";
    case "budgetLimited":
      return "Budget limited";
    default:
      return assertNever(status);
  }
}

function formatGoalElapsed(totalSeconds: number) {
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const parts = [
    days > 0 ? `${days}d` : undefined,
    hours > 0 || days > 0 ? `${hours}h` : undefined,
    minutes > 0 || hours > 0 || days > 0 ? `${minutes}m` : undefined,
    `${seconds}s`,
  ];
  return parts.filter(Boolean).join(" ");
}

function formatTokenCount(value: number) {
  return value.toLocaleString("en-US");
}

function assertNever(value: never): never {
  throw new Error(`Unhandled value: ${String(value)}`);
}
