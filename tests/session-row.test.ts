/**
 * Session row declutter rules: which single status icon wins and which chips
 * a row may show. Pure logic, so no component is mounted.
 */
import { describe, it, expect } from 'vitest';
import { placeDropdown, planRowChips, rowStatusIcons, ROW_CHIP_MAX } from '../renderer/session-row';
import { countHiddenSessions, hiddenFooterLabel } from '../renderer/hidden-sessions';
import type { Session } from '../renderer/state';

describe('rowStatusIcons', () => {
  it('shows nothing when no status applies', () => {
    expect(rowStatusIcons({})).toEqual({ primary: null, all: [] });
  });

  it('collapses to one icon: frozen > locked > scheduled > keep-warm', () => {
    const all = { frozen: true, locked: true, scheduledTooltip: 'Runs at 10:00', keepWarm: true };
    expect(rowStatusIcons(all).primary?.icon).toBe('❄️');
    expect(rowStatusIcons({ ...all, frozen: false }).primary?.icon).toBe('🔒');
    expect(rowStatusIcons({ ...all, frozen: false, locked: false }).primary?.icon).toBe('🕒');
    expect(rowStatusIcons({ keepWarm: true }).primary?.icon).toBe('⏰');
  });

  it('keeps every applicable status, in priority order, for the tooltip', () => {
    const { all } = rowStatusIcons({ frozen: true, locked: true, scheduledTooltip: 'Runs at 10:00', keepWarm: true });
    expect(all.map(s => s.key)).toEqual(['frozen', 'locked', 'scheduled', 'keepWarm']);
    expect(all.find(s => s.key === 'scheduled')?.title).toBe('Runs at 10:00');
  });

  it('ignores an empty scheduled tooltip', () => {
    expect(rowStatusIcons({ scheduledTooltip: '' }).primary).toBeNull();
    expect(rowStatusIcons({ scheduledTooltip: null }).primary).toBeNull();
  });
});

describe('planRowChips', () => {
  it('shows every chip while they fit the budget', () => {
    expect(planRowChips({})).toEqual({ shown: [], overflow: [] });
    expect(planRowChips({ unread: true })).toEqual({ shown: ['unread'], overflow: [] });
    expect(planRowChips({ unread: true, todos: true }).shown).toEqual(['unread', 'todos']);
  });

  it('never shows more than the budget: the last slot becomes a +N summary of the overflow', () => {
    const plan = planRowChips({ notifications: true, unread: true, todos: true, artifacts: true });
    expect(plan.shown).toEqual(['notifications']);
    expect(plan.overflow).toEqual(['unread', 'todos', 'artifacts']);
    // One real chip + the +N chip = the budget.
    expect(plan.shown.length + 1).toBe(ROW_CHIP_MAX);
  });

  it('ranks notifications and unread Chat above bookkeeping chips regardless of input order', () => {
    const plan = planRowChips({ artifacts: true, loop: true, subagents: true, scheduled: true, unread: true, notifications: true });
    expect([...plan.shown, ...plan.overflow]).toEqual(['notifications', 'unread', 'scheduled', 'subagents', 'loop', 'artifacts']);
  });

  it('honours a custom budget', () => {
    const plan = planRowChips({ notifications: true, unread: true, todos: true }, 3);
    expect(plan).toEqual({ shown: ['notifications', 'unread', 'todos'], overflow: [] });
  });
});

describe('hidden-session footer', () => {
  const session = (id: string, extra: Partial<Session> = {}): Session =>
    ({ id, name: id, cliType: 'claude-code', processId: 1, ...extra }) as Session;

  it('counts hidden local sessions only, including the active one', () => {
    const sessions = [
      session('a', { hidden: true }),
      session('b'),
      session('c', { hidden: true }),
      session('remote', { hidden: true, remote: { peerId: 'p', sessionId: 'r' } }),
    ];
    expect(countHiddenSessions(sessions)).toBe(2);
  });

  it('has no footer when nothing is hidden', () => {
    expect(hiddenFooterLabel(0, false)).toBeNull();
    expect(hiddenFooterLabel(0, true)).toBeNull();
  });

  it('offers the count to show them, and to hide them again', () => {
    expect(hiddenFooterLabel(3, false)).toBe('Show hidden (3)');
    expect(hiddenFooterLabel(3, true)).toBe('Hide hidden (3)');
  });
});

describe('placeDropdown', () => {
  const viewport = { width: 1000, height: 600 };

  it('opens under the anchor with right edges aligned', () => {
    expect(placeDropdown({ top: 100, bottom: 120, right: 900 }, 150, viewport)).toEqual({ top: 122, right: 100 });
  });

  it('flips above the anchor when the last row leaves no room below', () => {
    expect(placeDropdown({ top: 560, bottom: 580, right: 900 }, 150, viewport)).toEqual({ top: 408, right: 100 });
  });

  it('never goes above or left of the viewport', () => {
    expect(placeDropdown({ top: 20, bottom: 40, right: 1100 }, 590, viewport)).toEqual({ top: 0, right: 0 });
  });
});
