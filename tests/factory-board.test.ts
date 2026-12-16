import { describe, expect, it } from 'vitest';
import {
  boardStage,
  buildFactoryBoard,
  boardGridColumns,
  cardPreviewVisible,
  recentMerges,
  selectFactoryPlans,
  selectPushFailure,
} from '../renderer/factory/factory-board.js';
import type { PlanItem, PlanSequence } from '../src/types/plan.js';
import { factory, member } from './factory-test-data.js';

function plan(id: string, extra: Partial<PlanItem> = {}): PlanItem {
  return { id, dirPath: 'X:/repo', title: `title-${id}`, description: '', status: 'planning', createdAt: 1, updatedAt: 1, ...extra };
}

function sequence(id: string, order: number): PlanSequence {
  return { id, dirPath: 'X:/repo', title: `seq-${id}`, missionStatement: '', sharedMemory: '', order, createdAt: 1, updatedAt: 1 };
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

  it('recentMerges lists newest first, capped, with the push state as a badge', () => {
    const merges = [merge('a', 1), { ...merge(undefined, 2, 'failed'), error: 'rejected (non-fast-forward)' }, merge('c', 3)];
    const rows = recentMerges({ merges }, 2);
    expect(rows.map(m => [m.at, m.shortSha, m.badge.tone])).toEqual([[3, 'sha3', 'neutral'], [2, 'sha2', 'warn']]);
    expect(rows[1].badge.title).toContain('rejected (non-fast-forward)');
    expect(recentMerges({ merges: [{ ...merge('l', 4), push: 'local', error: 'no upstream' }] })[0].badge).toMatchObject({ tone: 'accent', title: expect.stringContaining('no upstream') });
    expect(recentMerges(undefined)).toEqual([]);
  });

  it('a conflict entry is a red row with its files, no sha, and does not count as merged', () => {
    const [row] = recentMerges({ merges: [conflict('S-a', 5)] });
    expect(row).toMatchObject({ shortSha: '', badge: { tone: 'error', label: 'conflict', title: expect.stringContaining('cart.txt') } });
    const node = { ...factory('f', [member('fm', 'factory-manager', [member('sm', 'sequence-manager', [worker('a')])])]), merges: [conflict('P-a', 1, 'a')] };
    const lane = buildFactoryBoard(node, [plan('a', { sequenceId: 's1', status: 'done' })], [sequence('s1', 0)]).lanes[0];
    expect(lane.done).toEqual([]);
    expect(lane.columns.ready[0].conflict).toEqual(['cart.txt']);
  });

  it('an SM whose branch has an open conflict marks its lane', () => {
    const sm = member('sm', 'sequence-manager', [], { branch: 'S-checkout' });
    const node = { ...factory('f', [member('fm', 'factory-manager', [sm])]), merges: [conflict('S-checkout', 1)] };
    expect(buildFactoryBoard(node, [], []).lanes[0].conflict).toEqual(['cart.txt']);
    expect(buildFactoryBoard({ ...node, merges: [] }, [], []).lanes[0]).not.toHaveProperty('conflict');
  });

  it('selectPushFailure counts failed pushes with the latest reason, and is null once none failed', () => {
    const merges = [{ ...merge('a', 1, 'failed'), error: 'old' }, merge('b', 2), { ...merge('c', 3, 'failed'), error: 'rejected' }, conflict('S-x', 4)];
    expect(selectPushFailure({ merges })).toEqual({ count: 2, error: 'rejected' });
    expect(selectPushFailure({ merges: [merge('a', 1)] })).toBeNull();
    expect(selectPushFailure(undefined)).toBeNull();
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

  it('gives an SM with no plan yet its own empty band, titled by the SM', () => {
    const board = buildFactoryBoard(factory('f', [sm('lonely')]), [], sequences);
    expect(board.lanes).toHaveLength(1);
    expect(board.lanes[0]).toMatchObject({ id: 'lonely', title: 'name-lonely', sequenceId: undefined, total: 0 });
    expect(board.isEmpty).toBe(false);
  });

  it('shows a worker with no plan as an in-progress card under its SM, titled by the session', () => {
    const board = buildFactoryBoard(factory('f', [sm('sm1', [member('free', 'worker')])]), [], sequences);
    expect(board.lanes[0].columns.inProgress.map(c => [c.key, c.title, c.plan, c.owner?.member.sessionId]))
      .toEqual([['session:free', 'name-free', undefined, 'free']]);
  });

  it('gives no band to a sequence without an SM', () => {
    const board = buildFactoryBoard(factory('f', [worker('a')]), [plan('a', { sequenceId: 's1', status: 'coding' })], sequences);
    expect(board.lanes).toEqual([]);
  });

  it('highlights every band whose SM has an open ask, not just the oldest', () => {
    const ask = (sessionId: string) => ({ sessionId, roleId: 'sequence-manager', question: '?', at: 1 });
    const node = factory('f', [sm('sm1'), sm('sm2'), sm('sm3')], { asks: [ask('sm3'), ask('sm1')] });
    expect(buildFactoryBoard(node, [], sequences).lanes.map(l => l.asking)).toEqual([true, false, true]);
  });

  it('flags a blocked plan and keeps it queued', () => {
    const plans = [plan('a', { sequenceId: 's1' }), plan('x', { sequenceId: 's1', status: 'blocked' })];
    const board = buildFactoryBoard(factory('f', [sm('sm1', [worker('a')])]), plans, sequences);
    expect(board.lanes[0].queued[0]).toMatchObject({ key: 'x', blocked: true, stage: 'queued' });
  });

  it('puts ad hoc roots in attached, not on a lane', () => {
    const board = buildFactoryBoard(factory('f', [member('fm', 'factory-manager'), member('mine', 'adhoc')]), [], sequences);
    expect(board.attached.map(r => r.member.sessionId)).toEqual(['mine']);
    expect(board.lanes).toEqual([]);
    expect(board.isEmpty).toBe(false);
  });

  it('is empty with no bands and no attached sessions', () => {
    const board = buildFactoryBoard(factory('f', [member('fm', 'factory-manager')]), [], sequences);
    expect(board).toMatchObject({ lanes: [], attached: [], isEmpty: true, allDone: false });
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

describe('boardGridColumns', () => {
  it('gives the sequence head and every stage column a fixed minimum, so a narrow pane scrolls instead of squashing', () => {
    expect(boardGridColumns()).toBe('minmax(220px, 1.2fr) repeat(3, minmax(200px, 1fr))');
  });
});

describe('cardPreviewVisible', () => {
  const lane = buildFactoryBoard(
    factory('f', [member('sm', 'sequence-manager', [worker('a')])]),
    [plan('a', { sequenceId: 's1' }), plan('q', { sequenceId: 's1' })],
    [],
  ).lanes[0];
  const card = lane.columns.inProgress[0];
  const queued = lane.queued[0];

  it.each([
    [false, false, true, false],
    [true, false, true, true],
    [false, true, true, true],
    [true, true, false, false],
  ])('hovered=%s focused=%s ownerLive=%s -> %s', (hovered, focused, ownerLive, shown) => {
    expect(cardPreviewVisible(card, { hovered, focused, ownerLive })).toBe(shown);
  });

  it('never shows on a card nobody is working', () => {
    expect(cardPreviewVisible(queued, { hovered: true, focused: true, ownerLive: true })).toBe(false);
  });
});
