import { describe, expect, it } from 'vitest';
import {
  boardStage,
  buildFactoryBoard,
  recentMerges,
  selectFactoryPlans,
} from '../renderer/factory/factory-board.js';
import type { PlanItem, PlanSequence } from '../src/types/plan.js';
import { factory, member } from './factory-test-data.js';

function plan(id: string, extra: Partial<PlanItem> = {}): PlanItem {
  return { id, dirPath: 'X:/repo', title: `title-${id}`, description: '', status: 'planning', createdAt: 1, updatedAt: 1, ...extra };
}

function sequence(id: string, order: number): PlanSequence {
  return { id, dirPath: 'X:/repo', title: `seq-${id}`, missionStatement: '', order, createdAt: 1, updatedAt: 1 };
}

const worker = (planId: string, id = `w-${planId}`) => member(id, 'worker', [], { planId });
const reviewer = (planId: string, id = `r-${planId}`) => member(id, 'reviewer', [], { planId });

describe('boardStage', () => {
  it.each([
    ['planning', [], 'queued'],
    ['ready', [], 'queued'],
    ['blocked', [], 'queued'],
    ['coding', [], 'inProgress'],
    ['planning', ['worker'], 'inProgress'],
    ['review', [], 'review'],
    ['coding', ['worker', 'reviewer'], 'review'],
    ['done', ['worker'], 'ready'],
    ['done', [], 'done'],
  ] as const)('%s held by %j -> %s', (status, roles, stage) => {
    const holders = roles.map(role => member(role, role, [], { planId: 'p' }));
    expect(boardStage(plan('p', { status }), holders)).toBe(stage);
  });
});

describe('merge log on the board', () => {
  const merge = (planId: string | undefined, at: number, push: 'ok' | 'failed' = 'ok') =>
    ({ state: 'merged' as const, from: `P-${at}`, into: 'main', sha: `sha${at}`, push, at, ...(planId ? { planId } : {}) });
  const conflict = (from: string, at: number, planId?: string) =>
    ({ state: 'conflict' as const, from, into: 'main', files: ['cart.txt'], at, ...(planId ? { planId } : {}) });

  it('a done plan whose branch has a recorded merge leaves Ready to merge for the Done counter', () => {
    const node = { ...factory('f', [member('fm', 'factory-manager', [member('sm', 'sequence-manager', [worker('a'), worker('b')])])]), merges: [merge('a', 1)] };
    const plans = [plan('a', { sequenceId: 's1', status: 'done' }), plan('b', { sequenceId: 's1', status: 'done' })];
    const lane = buildFactoryBoard(node, plans, [sequence('s1', 0)]).lanes[0];
    expect(lane.done.map(c => c.key)).toEqual(['a']);
    expect(lane.columns.ready.map(c => c.key)).toEqual(['b']);
  });

  it('a conflict entry is a red row with its files, no sha, and does not count as merged', () => {
    const [row] = recentMerges({ merges: [conflict('S-a', 5)] });
    expect(row).toMatchObject({ shortSha: '', badge: { tone: 'error', label: 'conflict', title: expect.stringContaining('cart.txt') } });
    const node = { ...factory('f', [member('fm', 'factory-manager', [member('sm', 'sequence-manager', [worker('a')])])]), merges: [conflict('P-a', 1, 'a')] };
    const lane = buildFactoryBoard(node, [plan('a', { sequenceId: 's1', status: 'done' })], [sequence('s1', 0)]).lanes[0];
    expect(lane.done).toEqual([]);
    expect(lane.columns.ready[0].conflict).toEqual(['cart.txt']);
  });
});

describe('selectFactoryPlans', () => {
  it('takes every plan of the members\' sequences and nothing else (no sequence-less plans, no suggestions)', () => {
    const members = [member('fm', 'factory-manager', [member('sm', 'sequence-manager', [worker('a'), worker('loose')])])];
    const dir = [
      plan('a', { sequenceId: 's1' }),
      plan('queued', { sequenceId: 's1' }),
      plan('other-seq', { sequenceId: 's2' }),
      plan('loose'),
      plan('unrelated'),
      plan('idea', { sequenceId: 's1', status: 'suggested' }),
    ];
    expect(selectFactoryPlans({ members }, dir).map(p => p.id).sort()).toEqual(['a', 'queued']);
  });
});

describe('buildFactoryBoard', () => {
  const sequences = [sequence('s1', 0), sequence('s2', 1)];
  const sm = (id: string, children: ReturnType<typeof member>[] = []) => member(id, 'sequence-manager', children);

  it('makes one band per SM in tree order, filled from its sequence, with cards by stage', () => {
    const node = factory('f', [member('fm', 'factory-manager', [
      sm('sm2', [reviewer('b')]),
      sm('sm1', [worker('a')]),
    ])]);
    const plans = [
      plan('b', { sequenceId: 's2', status: 'review' }),
      plan('a', { sequenceId: 's1', status: 'coding' }),
      plan('q', { sequenceId: 's1' }),
    ];
    const board = buildFactoryBoard(node, plans, sequences);
    expect(board.lanes.map(l => [l.id, l.title, l.sequenceId, l.manager.member.sessionId])).toEqual([
      ['sm2', 'seq-s2', 's2', 'sm2'], ['sm1', 'seq-s1', 's1', 'sm1'],
    ]);
    const s1 = board.lanes[1];
    expect(s1.columns.inProgress.map(c => [c.ref, c.owner?.member.sessionId])).toEqual([['a', 'w-a']]);
    expect(s1.queued.map(c => [c.ref, c.owner])).toEqual([['q', undefined]]);
    expect(board.lanes[0].columns.review[0].owner?.member.sessionId).toBe('r-b');
    expect(board.isEmpty).toBe(false);
    expect(board.allDone).toBe(false);
  });

  it('is all done only once every card has merged; a worker still holding a done plan is ready to merge', () => {
    const plans = [plan('a', { sequenceId: 's1', status: 'done' }), plan('b', { sequenceId: 's1', status: 'done' })];
    const holding = buildFactoryBoard(factory('f', [sm('sm1', [worker('a'), worker('b')])]), plans, sequences);
    expect(holding.lanes[0].columns.ready.map(c => c.key)).toEqual(['a', 'b']);
    expect(holding.allDone).toBe(false);

    // Workers released after merge; the SM still reaches the sequence through a reviewer's last plan.
    const finished = buildFactoryBoard(factory('f', [sm('sm1', [member('r', 'adhoc', [], { planId: 'a' })])]), plans, sequences);
    expect(finished.lanes[0].done.map(c => c.key)).toEqual(['a', 'b']);
    expect(finished.allDone).toBe(true);
  });
});

