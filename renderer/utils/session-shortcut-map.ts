import type { NavItem } from '../session-groups.js';

const SLOT_COUNT = 10;

/**
 * Single source of truth for session display ordering.
 *
 * Returns session-card IDs in navList order, excluding sessions that are in a grid window.
 * Collapsed-group sessions are naturally absent from navList and
 * thus excluded — they become reachable when the group is expanded.
 *
 * Used by both Ctrl+N slot assignment (buildSessionShortcutMap) and Ctrl+Tab
 * cycling (getTabCycleSessionIds) to guarantee identical ordering.
 */
export function getOrderedSessionIds(
  navList: NavItem[],
  gridSessionIds: Set<string>,
): string[] {
  const ids: string[] = [];
  for (const item of navList) {
    if (item.type !== 'session-card') continue;
    if (gridSessionIds.has(item.id)) continue;
    ids.push(item.id);
  }
  return ids;
}

/**
 * Maps the rows in navList display order to their Ctrl+N slot: a session's id, or a huddle's plan id.
 * Slots 1–9 → Ctrl+1..9; slot 0 → Ctrl+0 (position 10).
 * Skips non-session-card sessions and those in a grid window. Ctrl+Tab goes by getOrderedSessionIds,
 * which has no huddles: it moves between terminals, and a huddle has none of its own.
 */
export function buildSessionShortcutMap(
  navList: NavItem[],
  gridSessionIds: Set<string>,
): Map<string, number> {
  const sessionIds = new Set(getOrderedSessionIds(navList, gridSessionIds));
  const ordered = navList.filter(item => item.type === 'huddle' || sessionIds.has(item.id)).map(item => item.id);
  const map = new Map<string, number>();

  for (let pos = 0; pos < Math.min(ordered.length, SLOT_COUNT); pos++) {
    map.set(ordered[pos], pos < 9 ? pos + 1 : 0);
  }

  return map;
}

/**
 * The next row the D-pad (or the list's mouse wheel) lands on when stepping
 * `direction` from `from`: group headers and every session shown in the main
 * window, but never a session that is in a grid. `null` when there is no such
 * row before the end of the list.
 */
export function stepNavIndex(
  navList: readonly NavItem[],
  from: number,
  direction: 1 | -1,
  gridSessionIds: ReadonlySet<string>,
): number | null {
  for (let index = from + direction; index >= 0 && index < navList.length; index += direction) {
    const item = navList[index]!;
    if (item.type === 'session-card' && gridSessionIds.has(item.id)) continue;
    return index;
  }
  return null;
}
