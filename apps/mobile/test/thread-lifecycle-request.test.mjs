import {
  createForkThreadRequest,
  createReviewThreadRequest,
  existingThreadTurnIds,
} from "../src/lib/thread-lifecycle-request.ts";

describe("thread lifecycle requests", () => {
  it("forks latest without a lastTurnId", () => {
    expect(createForkThreadRequest({ point: "latest" })).toEqual({});
  });

  it("forks at a selected existing turn", () => {
    expect(createForkThreadRequest({ lastTurnId: " turn-2 ", point: "turn" })).toEqual({
      lastTurnId: "turn-2",
    });
    expect(() => createForkThreadRequest({ lastTurnId: " ", point: "turn" })).toThrow(
      "Select or enter a lastTurnId before forking.",
    );
  });

  it("extracts unique turn ids in conversation order", () => {
    expect(
      existingThreadTurnIds([
        { turnId: "turn-1" },
        { turnId: "turn-1" },
        {},
        { turnId: " turn-2 " },
      ]),
    ).toEqual(["turn-1", "turn-2"]);
  });

  it.each([
    {
      expected: { delivery: "detached", target: { type: "uncommittedChanges" } },
      input: { delivery: "detached", targetType: "uncommittedChanges" },
    },
    {
      expected: { delivery: "inline", target: { branch: "main", type: "baseBranch" } },
      input: { delivery: "inline", targetType: "baseBranch", value: " main " },
    },
    {
      expected: { delivery: "detached", target: { sha: "abc123", type: "commit" } },
      input: { delivery: "detached", targetType: "commit", value: "abc123" },
    },
    {
      expected: {
        delivery: "inline",
        target: { instructions: "Focus on auth", type: "custom" },
      },
      input: { delivery: "inline", targetType: "custom", value: " Focus on auth " },
    },
  ])("builds a $input.targetType review", ({ expected, input }) => {
    expect(createReviewThreadRequest(input)).toEqual(expected);
  });

  it.each([
    { delivery: "detached", targetType: "baseBranch", value: "" },
    { delivery: "detached", targetType: "commit", value: "" },
    { delivery: "detached", targetType: "custom", value: "" },
  ])("rejects an empty $targetType review value", (input) => {
    expect(() => createReviewThreadRequest(input)).toThrow("is required");
  });
});
