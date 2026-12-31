export function translateCausedBy(
  callIds: readonly number[],
  resolveCallId: (callId: number) => number | undefined,
): number[] | undefined {
  if (callIds.length === 0) return [];
  const resolved = new Set<number>();
  for (const callId of callIds) {
    const mapped = resolveCallId(callId);
    if (mapped !== undefined && Number.isInteger(mapped) && mapped >= 0) resolved.add(mapped);
  }
  if (resolved.size === 0) return undefined;
  return [...resolved].sort((a, b) => a - b);
}
