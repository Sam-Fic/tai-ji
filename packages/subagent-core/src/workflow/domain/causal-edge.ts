export function normalizeCausedBy(raw: readonly number[] | undefined): number[] | undefined {
  if (raw === undefined) return undefined;
  const valid = raw.filter((id) => Number.isInteger(id) && id >= 0);
  return [...new Set(valid)].sort((a, b) => a - b);
}

export function causedByEquals(
  a: readonly number[] | undefined,
  b: readonly number[] | undefined,
): boolean {
  const na = normalizeCausedBy(a);
  const nb = normalizeCausedBy(b);
  if (na === undefined || nb === undefined) return na === nb;
  if (na.length !== nb.length) return false;
  return na.every((id, index) => id === nb[index]);
}
