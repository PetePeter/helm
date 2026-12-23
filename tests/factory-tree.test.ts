import { describe, expect, it } from 'vitest';
import { getActivityColor } from '../renderer/state-colors.js';
import {
  factoryQuotaGroups,
  flattenFactoryTree,
  indexSessions,
  joinMemberSession,
  selectPendingBanner,
  type FactorySessionLike,
} from '../renderer/factory/factory-tree.js';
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

describe('joinMemberSession', () => {
  it('falls back to the backend name and an idle dot when the session is gone', () => {
    const view = joinMemberSession(member('gone', 'worker'), indexSessions([]), new Map([['gone', 'active']]), NOW);
    expect(view).toMatchObject({ live: false, displayName: 'name-gone', activityLevel: 'idle', mission: undefined, eta: undefined });
    expect(getActivityColor(view.activityLevel)).toBe(getActivityColor('idle'));
  });
});

describe('selectPendingBanner', () => {
  const tree = sampleTree();

  it('shows the oldest of several open asks, with the count', () => {
    const f = factory('f', tree, { asks: [
      { sessionId: 'sm-a', roleId: 'sequence-manager', question: 'first', at: 1 },
      { sessionId: 'fm', roleId: 'factory-manager', question: 'second', at: 2 },
    ] });
    expect(selectPendingBanner(f, new Map())).toMatchObject({ sessionId: 'sm-a', question: 'first', count: 2 });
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
});

