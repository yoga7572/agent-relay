export type ThreadSnapshotErrors = Readonly<Record<string, string | undefined>>;

export function shouldBlockTimelineForSnapshot(
  isLoading: boolean | undefined,
  messageCount: number,
) {
  return Boolean(isLoading) && messageCount === 0;
}

export function updateThreadSnapshotError(
  current: ThreadSnapshotErrors,
  threadId: string,
  error: string | undefined,
): ThreadSnapshotErrors {
  if (error) {
    return current[threadId] === error ? current : { ...current, [threadId]: error };
  }
  if (!(threadId in current)) {
    return current;
  }
  const next = { ...current };
  delete next[threadId];
  return next;
}
