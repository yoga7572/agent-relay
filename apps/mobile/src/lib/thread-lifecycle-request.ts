import type { ChatMessage, ForkThreadRequest, ReviewThreadRequest } from "codex-relay/api-schema";

export type ForkPoint = "latest" | "turn";
export type ReviewTargetType = ReviewThreadRequest["target"]["type"];

export function createForkThreadRequest(input: {
  lastTurnId?: string;
  point: ForkPoint;
}): ForkThreadRequest {
  if (input.point === "latest") {
    return {};
  }

  const lastTurnId = input.lastTurnId?.trim();
  if (!lastTurnId) {
    throw new Error("Select or enter a lastTurnId before forking.");
  }
  return { lastTurnId };
}

export function createReviewThreadRequest(input: {
  delivery: ReviewThreadRequest["delivery"];
  targetType: ReviewTargetType;
  value?: string;
}): ReviewThreadRequest {
  const value = input.value?.trim();
  switch (input.targetType) {
    case "uncommittedChanges":
      return { delivery: input.delivery, target: { type: "uncommittedChanges" } };
    case "baseBranch":
      return {
        delivery: input.delivery,
        target: { branch: requiredReviewValue(value, "Base branch"), type: "baseBranch" },
      };
    case "commit":
      return {
        delivery: input.delivery,
        target: { sha: requiredReviewValue(value, "Commit SHA"), type: "commit" },
      };
    case "custom":
      return {
        delivery: input.delivery,
        target: { instructions: requiredReviewValue(value, "Review instructions"), type: "custom" },
      };
  }
}

export function existingThreadTurnIds(messages: readonly Pick<ChatMessage, "turnId">[]): string[] {
  const seen = new Set<string>();
  const turnIds: string[] = [];
  for (const message of messages) {
    const turnId = message.turnId?.trim();
    if (turnId && !seen.has(turnId)) {
      seen.add(turnId);
      turnIds.push(turnId);
    }
  }
  return turnIds;
}

function requiredReviewValue(value: string | undefined, label: string) {
  if (!value) {
    throw new Error(`${label} is required.`);
  }
  return value;
}
