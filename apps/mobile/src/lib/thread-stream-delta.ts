export type StreamDeltaMergeResult =
  | { content: string; status: "applied" | "covered" }
  | { reason: "gap" | "overlap-conflict"; status: "conflict" };

export function mergeThreadStreamDelta(
  existingContent: string,
  incomingDelta: string,
  offset?: number,
): StreamDeltaMergeResult {
  if (offset === undefined) {
    const suffix =
      existingContent && incomingDelta.startsWith(existingContent)
        ? incomingDelta.slice(existingContent.length)
        : incomingDelta;
    return {
      content: `${existingContent}${suffix}`,
      status: suffix ? "applied" : "covered",
    };
  }

  if (offset > existingContent.length) {
    return { reason: "gap", status: "conflict" };
  }

  const overlapLength = Math.min(existingContent.length - offset, incomingDelta.length);
  if (
    existingContent.slice(offset, offset + overlapLength) !== incomingDelta.slice(0, overlapLength)
  ) {
    return { reason: "overlap-conflict", status: "conflict" };
  }

  const suffix = incomingDelta.slice(overlapLength);
  return {
    content: `${existingContent}${suffix}`,
    status: suffix ? "applied" : "covered",
  };
}
