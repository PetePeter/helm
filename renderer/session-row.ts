/**
 * Session row declutter rules — pure, no DOM.
 *
 * A row's first line carries the name, at most {@link ROW_CHIP_MAX} chips and
 * one status icon. Everything that does not fit is not dropped: it moves to
 * the row tooltip and to the selected row's extra line. These functions decide
 * what is promoted and what moves.
 */

export type StatusKey = 'frozen' | 'locked' | 'scheduled' | 'keepWarm';

export interface StatusIcon {
  key: StatusKey;
  icon: string;
  title: string;
}

export interface RowStatusInput {
  frozen?: boolean;
  locked?: boolean;
  /** Tooltip of the pending scheduled task aimed at this row; empty/absent = none. */
  scheduledTooltip?: string | null;
  keepWarm?: boolean;
}

/**
 * Most important first: a frozen row takes no input at all, so that outranks a
 * lock (closure only), which outranks the two background statuses.
 */
export function rowStatusIcons(input: RowStatusInput): { primary: StatusIcon | null; all: StatusIcon[] } {
  const all: StatusIcon[] = [];
  if (input.frozen) all.push({ key: 'frozen', icon: '❄️', title: 'Frozen — no input reaches it' });
  if (input.locked) all.push({ key: 'locked', icon: '🔒', title: 'Locked against closure' });
  if (input.scheduledTooltip) all.push({ key: 'scheduled', icon: '🕒', title: input.scheduledTooltip });
  if (input.keepWarm) all.push({ key: 'keepWarm', icon: '⏰', title: 'Keeping cache warm' });
  return { primary: all[0] ?? null, all };
}

export type RowChipKey = 'notifications' | 'unread' | 'scheduled' | 'todos' | 'subagents' | 'loop' | 'artifacts';

/** Priority order: what wants the user's attention first, bookkeeping last. */
const ROW_CHIP_ORDER: readonly RowChipKey[] = ['notifications', 'unread', 'scheduled', 'todos', 'subagents', 'loop', 'artifacts'];

/** Chips on line 1, the "+N" summary included. */
export const ROW_CHIP_MAX = 2;

export interface RowChipPlan {
  /** Chips rendered on line 1, in priority order. */
  shown: RowChipKey[];
  /** Chips folded into a "+N" chip; the selected row's extra line and the tooltip list them. */
  overflow: RowChipKey[];
}

/**
 * Pick the chips line 1 may show. When more apply than the budget allows, the
 * last slot is spent on a "+N" summary instead of one more chip, so the line
 * never exceeds `max` chips and the user can tell something is folded away.
 */
export function planRowChips(present: Partial<Record<RowChipKey, boolean>>, max = ROW_CHIP_MAX): RowChipPlan {
  const active = ROW_CHIP_ORDER.filter(key => present[key]);
  if (active.length <= max) return { shown: active, overflow: [] };
  return { shown: active.slice(0, max - 1), overflow: active.slice(max - 1) };
}
