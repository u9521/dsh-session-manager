export type SortDirection = 'asc' | 'desc'

/** Compare two display strings deterministically using locale collation. */
export function compareText(a: string, b: string): number {
  return a.localeCompare(b)
}

/**
 * Compare two nullable numeric timestamps/values, always placing `null` and
 * `undefined` after concrete numbers regardless of sort direction.
 */
export function compareNullableNumber(
  a: number | null | undefined,
  b: number | null | undefined,
  direction: SortDirection,
): number {
  const aMissing = a === null || a === undefined
  const bMissing = b === null || b === undefined
  if (aMissing && bMissing) return 0
  if (aMissing) return 1
  if (bMissing) return -1
  return direction === 'asc' ? a - b : b - a
}

/** Return a shallow-copied array sorted with the provided comparator. */
export function sortItems<T>(
  items: readonly T[],
  compare: (a: T, b: T) => number,
): T[] {
  return [...items].sort(compare)
}
