import { describe, expect, it } from 'vitest';
import { useAppStore } from '../renderer/stores/app.js';
import { getActivityColor } from '../renderer/state-colors.js';
import {
  factoryQuotaGroups,
  flattenFactoryTree,
  indexSessions,
  joinMemberSession,
  selectAskRail,
  selectPendingBanner,
  type FactorySessionLike,
  factoryCapView,
} from '../renderer/factory/factory-tree.js';
import { factoryRole } from '../renderer/factory/factory-roles.js';
import type { SessionQuotaUsageSnapshot } from '../src/session/quota-usage.js';
import { factory, member, sampleTree } from './factory-test-data.js';

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);

function session(id: string, extra: Partial<FactorySessionLike> = {}): FactorySessionLike {
  return { id, name: `live-${id}`, cliType: 'claude', ...extra };
}

function quota(fiveHour: number, weekly: number, measuredAtEpochMs = NOW - 60_000): SessionQuotaUsageSnapshot {
  return {
    fiveHour: { usedPercent: fiveHour, resetsAtEpochMs: NOW + 3_600_000 },
    weekly: { usedPercent: weekly, resetsAtEpochMs: NOW + 86_400_000 },
    measuredAtEpochMs,
  };
}

describe('flattenFactoryTree', () => {
  it('lists the tree depth-first with one depth step per level', () => {
    const rows = flattenFactoryTree(sampleTree(), new Set());
    expect(rows.map(row => [row.member.sessionId, row.depth])).toEqual([
      ['fm', 0], ['sm-a', 1], ['w1', 2], ['r1', 2], ['sm-b', 1], ['w2', 2], ['adhoc', 0],
    ]);
  });

  it('hides a collapsed sequence manager subtree but keeps its sibling and reports what is hidden', () => {
    const rows = flattenFactoryTree(sampleTree(), new Set(['sm-a']));
    expect(rows.map(row => row.member.sessionId)).toEqual(['fm', 'sm-a', 'sm-b', 'w2', 'adhoc']);
    const collapsed = rows.find(row => row.member.sessionId === 'sm-a');
    expect(collapsed).toMatchObject({ collapsible: true, collapsed: true, hiddenCount: 2 });
  });

  it('hides everything beneath a collapsed factory manager', () => {
    const rows = flattenFactoryTree(sampleTree(), new Set(['fm']));
    expect(rows.map(row => row.member.sessionId)).toEqual(['fm', 'adhoc']);
    expect(rows[0]).toMatchObject({ collapsed: true, hiddenCount: 5 });
  });

  it('only managers with children collapse; a stale collapse id on a worker or a childless manager is ignored', () => {
    const tree = [member('sm-empty', 'sequence-manager'), member('w', 'worker', [member('inner', 'worker')])];
    const rows = flattenFactoryTree(tree, new Set(['sm-empty', 'w']));
    expect(rows.map(row => row.member.sessionId)).toEqual(['sm-empty', 'w', 'inner']);
    expect(rows.every(row => !row.collapsible && !row.collapsed)).toBe(true);
  });

  it('shows a session once when the backend repeats an id', () => {
    const tree = [member('fm', 'factory-manager', [member('dup', 'worker')]), member('dup', 'adhoc')];
    expect(flattenFactoryTree(tree, new Set()).map(row => row.member.sessionId)).toEqual(['fm', 'dup']);
  });
});

describe('factoryRole', () => {
  it('sends managers to Chat only and treats an unknown role as ad-hoc', () => {
    expect(factoryRole('factory-manager').opensChat).toBe(true);
    expect(factoryRole('sequence-manager').opensChat).toBe(true);
    for (const roleId of ['worker', 'reviewer', 'adhoc', 'something-new']) expect(factoryRole(roleId).opensChat).toBe(false);
    expect(factoryRole('something-new').tag).toBe('ADHOC');
    expect(factoryRole('constructor').tag).toBe('ADHOC');
  });
});

describe('joinMemberSession', () => {
  it('joins the live store session: its current name, activity level, mission and ETA', () => {
    const live = session('w1', {
      name: 'Renamed worker',
      mission: { text: '  Fix tab focus  ', setBy: 'ai', setAt: NOW },
      eta: { at: NOW + 600_000, setAt: NOW },
    });
    const view = joinMemberSession(member('w1', 'worker'), indexSessions([live]), new Map([['w1', 'active']]), NOW);
    expect(view).toMatchObject({ live: true, displayName: 'Renamed worker', activityLevel: 'active', mission: 'Fix tab focus' });
    expect(view.eta?.isLate).toBe(false);
  });

  it('flags a late ETA', () => {
    const live = session('w1', { eta: { at: NOW - 5 * 60_000, setAt: NOW - 3_600_000 } });
    expect(joinMemberSession(member('w1', 'worker'), indexSessions([live]), new Map(), NOW).eta?.isLate).toBe(true);
  });

  it('falls back to the backend name and an idle dot when the session is gone', () => {
    const view = joinMemberSession(member('gone', 'worker'), indexSessions([]), new Map([['gone', 'active']]), NOW);
    expect(view).toMatchObject({ live: false, displayName: 'name-gone', activityLevel: 'idle', mission: undefined, eta: undefined });
    expect(getActivityColor(view.activityLevel)).toBe(getActivityColor('idle'));
  });

  it('defaults a live session with no reported level to idle', () => {
    const view = joinMemberSession(member('w1', 'worker'), indexSessions([session('w1')]), new Map(), NOW);
    expect(view.activityLevel).toBe('idle');
  });

  it('reads the real app store: sessions and activity levels by session id', () => {
    const { state } = useAppStore();
    state.sessions.push({ id: 'real-1', name: 'Store name', cliType: 'claude', processId: 1 });
    state.sessionActivityLevels.set('real-1', 'inactive');
    try {
      const view = joinMemberSession(member('real-1', 'worker'), indexSessions(state.sessions), state.sessionActivityLevels, NOW);
      expect(view).toMatchObject({ live: true, displayName: 'Store name', activityLevel: 'inactive' });
      expect(getActivityColor(view.activityLevel)).not.toBe(getActivityColor('active'));
    } finally {
      state.sessions.splice(0, state.sessions.length);
      state.sessionActivityLevels.clear();
    }
  });
});

describe('selectPendingBanner', () => {
  const tree = sampleTree();

  it('is null when nobody is waiting', () => {
    expect(selectPendingBanner(factory('f', tree), new Map())).toBeNull();
    expect(selectPendingBanner(undefined, new Map())).toBeNull();
  });

  it('names the asker from the live session, with its role tag and question', () => {
    const f = factory('f', tree, { asks: [{ sessionId: 'sm-a', roleId: 'sequence-manager', question: ' Merge first? ', at: 5 }] });
    const banner = selectPendingBanner(f, indexSessions([session('sm-a', { name: 'tabs' })]));
    expect(banner).toEqual({ sessionId: 'sm-a', roleTag: 'SM', who: 'tabs', question: 'Merge first?', at: 5, askerLive: true, count: 1 });
  });

  it('falls back to the tree name, then to the role, when the session is not in the store', () => {
    const inTree = factory('f', tree, { asks: [{ sessionId: 'fm', roleId: 'factory-manager', question: 'q', at: 1 }] });
    expect(selectPendingBanner(inTree, new Map())?.who).toBe('name-fm');
    const orphan = factory('f', tree, { asks: [{ sessionId: 'dropped', roleId: 'factory-manager', question: 'q', at: 1 }] });
    expect(selectPendingBanner(orphan, new Map())).toMatchObject({ sessionId: 'dropped', who: 'Factory manager', roleTag: 'FM', askerLive: false });
    expect(selectPendingBanner(inTree, new Map())?.askerLive).toBe(false);
  });

  it('shows the oldest of several open asks, with the count', () => {
    const f = factory('f', tree, { asks: [
      { sessionId: 'sm-a', roleId: 'sequence-manager', question: 'first', at: 1 },
      { sessionId: 'fm', roleId: 'factory-manager', question: 'second', at: 2 },
    ] });
    expect(selectPendingBanner(f, new Map())).toMatchObject({ sessionId: 'sm-a', question: 'first', count: 2 });
  });

  it('keeps the banner when the question text is empty', () => {
    const f = factory('f', tree, { asks: [{ sessionId: 'fm', roleId: 'factory-manager', question: '  ', at: 1 }] });
    expect(selectPendingBanner(f, new Map())?.question).toBe('is waiting for you');
  });
});

describe('selectAskRail', () => {
  const tree = sampleTree();

  it('is empty when nothing was ever asked', () => {
    expect(selectAskRail(factory('f', tree), new Map())).toEqual({ open: [], settled: [] });
    expect(selectAskRail(undefined, new Map())).toEqual({ open: [], settled: [] });
  });

  it('lists every open ask oldest first, named like the banner', () => {
    const f = factory('f', tree, { asks: [
      { sessionId: 'sm-a', roleId: 'sequence-manager', question: ' first ', at: 1 },
      { sessionId: 'dropped', roleId: 'factory-manager', question: '', at: 2 },
    ] });
    const rail = selectAskRail(f, indexSessions([session('sm-a', { name: 'tabs' })]));
    expect(rail.open).toEqual([
      { sessionId: 'sm-a', roleTag: 'SM', who: 'tabs', question: 'first', at: 1, askerLive: true },
      { sessionId: 'dropped', roleTag: 'FM', who: 'Factory manager', question: 'is waiting for you', at: 2, askerLive: false },
    ]);
  });

  it('lists settled asks newest first with their answers', () => {
    const f = factory('f', tree, { settledAsks: [
      { sessionId: 'sm-b', roleId: 'sequence-manager', question: 'old', at: 1, settledAt: 10, answer: 'AC only' },
      { sessionId: 'fm', roleId: 'factory-manager', question: 'new', at: 2, settledAt: 20 },
    ] });
    const { settled } = selectAskRail(f, new Map());
    expect(settled.map(row => [row.who, row.question, row.settledAt, row.answer])).toEqual([
      ['name-fm', 'new', 20, undefined],
      ['name-sm-b', 'old', 10, 'AC only'],
    ]);
  });
});

describe('factoryQuotaGroups', () => {
  it('takes the freshest reading per CLI type and ignores stale ones', () => {
    const sessions = [
      session('fm', { quotaUsage: quota(10, 20, NOW - 120_000) }),
      session('w1', { quotaUsage: quota(87, 40, NOW - 30_000) }),
      session('w2', { cliType: 'codex', quotaUsage: quota(5, 5, NOW - 60 * 60_000) }),
    ];
    const groups = factoryQuotaGroups(sampleTree(), indexSessions(sessions), NOW);
    expect(groups).toHaveLength(1);
    expect(groups[0].cliType).toBe('claude');
    expect(groups[0].meters.map(m => [m.key, m.usedPercent, m.level])).toEqual([['fiveHour', 87, 'warn'], ['weekly', 40, 'ok']]);
  });

  it('marks a nearly spent window hot and skips sessions outside the factory', () => {
    const sessions = [session('fm', { quotaUsage: quota(95, 10) }), session('outsider', { cliType: 'codex', quotaUsage: quota(99, 99) })];
    const groups = factoryQuotaGroups(sampleTree(), indexSessions(sessions), NOW);
    expect(groups.map(g => g.cliType)).toEqual(['claude']);
    expect(groups[0].meters[0].level).toBe('hot');
  });

  it('is empty when no member reports a quota', () => {
    expect(factoryQuotaGroups(sampleTree(), indexSessions([session('fm')]), NOW)).toEqual([]);
  });
});

describe('factoryCapView', () => {
  const NOW = 1_800_000_000_000;
  it('stays quiet when ok', () => {
    expect(factoryCapView({ state: 'ok' }, NOW)).toBeNull();
  });
  it('winding shows the reason and when the window resets', () => {
    const view = factoryCapView({ state: 'winding', reason: 'Claude 5h quota 92% used (cap 90%)', resumesAt: NOW + 90 * 60_000 }, NOW);
    expect(view).toMatchObject({ tone: 'error', label: expect.stringMatching(/Winding down/) });
    expect(view?.banner).toMatch(/^Claude 5h quota 92% used \(cap 90%\); spawning resumes when the window resets in 1h 30m/);
  });
  it('winding past its reset drops the countdown, stale shows the reason alone', () => {
    expect(factoryCapView({ state: 'winding', reason: 'r', resumesAt: NOW - 1 }, NOW)?.banner).toBe('r');
    expect(factoryCapView({ state: 'stale', reason: 'Codex quota reading is stale: 1 worker at a time' }, NOW))
      .toEqual({ tone: 'warn', label: '◌ Stale reading · 1 worker', banner: 'Codex quota reading is stale: 1 worker at a time' });
  });
});
