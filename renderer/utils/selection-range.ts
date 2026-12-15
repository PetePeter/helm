/**
 * Range selection in the session list: every row between the anchor (the last
 * row toggled) and the clicked one, inclusive, in display order. Pure so the
 * Shift+click rule is testable without a list.
 */
export function selectionRange(orderedIds: readonly string[], anchor: string | null, target: string): string[] {
  const to = orderedIds.indexOf(target);
  if (to < 0) return [];
  const from = anchor === null ? -1 : orderedIds.indexOf(anchor);
  // No usable anchor: the range is just the clicked row.
  if (from < 0) return [target];
  const [start, end] = from <= to ? [from, to] : [to, from];
  return orderedIds.slice(start, end + 1);
}
