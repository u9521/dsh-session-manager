/**
 * Return every id in `selectableIds` that is not currently in `selected`.
 * Hidden or non-selectable ids outside `selectableIds` are automatically dropped.
 */
export function invertSelection(
  selected: ReadonlySet<string>,
  selectableIds: readonly string[],
): Set<string> {
  const next = new Set<string>()
  for (const id of selectableIds) {
    if (!selected.has(id)) next.add(id)
  }
  return next
}
