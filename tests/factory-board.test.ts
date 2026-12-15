import { describe, expect, it } from 'vitest';
import {
  boardStage,
  buildFactoryBoard,
  boardGridColumns,
  cardPreviewVisible,
  selectFactoryPlans,
  UNASSIGNED_LANE,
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
    ['done', [], 'merged'],
  ] as const)('%s held by %j -> %s', (status, roles, stage) => {
    const holders = roles.map(role => member(role, role, [], { planId: 'p' }));
    expect(boardStage(plan('p', { status }), holders)).toBe(stage);
  });
});

describe('selectFactoryPlans', () => {
  it('takes every plan of the members\' sequences, plus held plans with no sequence, and nothing else', () => {
    const members = [member('fm', 'factory-manager', [member('sm', 'sequence-manager', [worker('a'), worker('loose')])])];
    const dir = [
      plan('a', { sequenceId: 's1' }),
      plan('queued', { sequenceId: 's1' }),
      plan('other-seq', { sequenceId: 's2' }),
      plan('loose'),
      plan('unrelated'),
      plan('idea', { sequenceId: 's1', status: 'suggested' }),
    ];
    const held = dir.filter(p => p.id === 'a' || p.id === 'loose');
    expect(selectFactoryPlans(members, held, dir).map(p => p.id).sort()).toEqual(['a', 'loose', 'queued']);
  });
});

describe('buildFactoryBoard', () => {
  const sequences = [sequence('s2', 1), sequence('s1', 0)];

  it('lays out one lane per sequence in sequence order, headed by its SM, with unassigned last', () => {
    const node = factory('f', [member('fm', 'factory-manager', [
      member('sm1', 'sequence-manager', [worker('a')]),
      member('sm2', 'sequence-manager', [reviewer('b')]),
      worker('loose'),
    ])]);
    const plans = [
      plan('loose'),
      plan('b', { sequenceId: 's2', status: 'review' }),
      plan('a', { sequenceId: 's1', status: 'coding' }),
      plan('q', { sequenceId: 's1' }),
    ];
    const board = buildFactoryBoard(node, plans, sequences);
    expect(board.lanes.map(l => [l.id, l.title, l.manager?.member.sessionId])).toEqual([
      ['s1', 'seq-s1', 'sm1'], ['s2', 'seq-s2', 'sm2'], [UNASSIGNED_LANE, 'Unassigned', undefined],
    ]);
    const s1 = board.lanes[0];
    expect(s1.columns.inProgress.map(c => [c.plan.id, c.owner?.member.sessionId])).toEqual([['a', 'w-a']]);
    expect(s1.columns.queued.map(c => [c.plan.id, c.owner])).toEqual([['q', undefined]]);
    expect(board.lanes[1].columns.review[0].owner?.member.sessionId).toBe('r-b');
    expect(board.isEmpty).toBe(false);
    expect(board.allDone).toBe(false);
  });

  it('flags a blocked plan and keeps it queued', () => {
    const board = buildFactoryBoard(factory('f'), [plan('x', { sequenceId: 's1', status: 'blocked' })], sequences);
    expect(board.lanes[0].columns.queued[0]).toMatchObject({ blocked: true, stage: 'queued' });
  });

  it('puts ad hoc roots in attached, not on a lane', () => {
    const board = buildFactoryBoard(factory('f', [member('fm', 'factory-manager'), member('mine', 'adhoc')]), [], sequences);
    expect(board.attached.map(r => r.member.sessionId)).toEqual(['mine']);
    expect(board.lanes).toEqual([]);
    expect(board.isEmpty).toBe(false);
  });

  it('is empty with no plans and no attached sessions', () => {
    const board = buildFactoryBoard(factory('f', [member('fm', 'factory-manager')]), [], sequences);
    expect(board).toMatchObject({ lanes: [], attached: [], isEmpty: true, allDone: false });
  });

  it('is all done only once every card has merged; a worker still holding a done plan is ready to merge', () => {
    const plans = [plan('a', { sequenceId: 's1', status: 'done' }), plan('b', { sequenceId: 's1', status: 'done' })];
    const holding = buildFactoryBoard(factory('f', [worker('b')]), plans, sequences);
    expect(holding.lanes[0].columns.ready.map(c => c.plan.id)).toEqual(['b']);
    expect(holding.allDone).toBe(false);

    const finished = buildFactoryBoard(factory('f'), plans, sequences);
    expect(finished.lanes[0]).toMatchObject({ total: 2, merged: 2 });
    expect(finished.allDone).toBe(true);
  });
});

describe('boardGridColumns', () => {
  it('gives the sequence head and every stage column a fixed minimum, so a narrow pane scrolls instead of squashing', () => {
    expect(boardGridColumns()).toBe('minmax(220px, 1.2fr) repeat(5, minmax(200px, 1fr))');
  });
});

describe('loadFactoryPlans', () => {
  it('reads the held plans\' directories and keeps only the factory\'s sequences', async () => {
    const { loadFactoryPlans } = await import('../renderer/factory/factory-board-source.js');
    const store = [
      plan('a', { sequenceId: 's1' }), plan('q', { sequenceId: 's1' }),
      plan('x', { sequenceId: 's2' }), plan('gone-dir', { dirPath: 'X:/other' }),
    ];
    const seqs = [sequence('s1', 0), sequence('s2', 1)];
    const bridge = {
      planGetItem: async (id: string) => store.find(p => p.id === id) ?? null,
      planList: async (dir: string) => store.filter(p => p.dirPath === dir),
      planSequenceList: async (dir: string) => seqs.filter(s => s.dirPath === dir),
    };
    const result = await loadFactoryPlans([worker('a'), worker('missing')], bridge);
    expect(result.plans.map(p => p.id).sort()).toEqual(['a', 'q']);
    expect(result.sequences.map(s => s.id)).toEqual(['s1']);
    expect(result.dirs).toEqual(['X:/repo']);
  });
});

describe('cardPreviewVisible', () => {
  const card = buildFactoryBoard(factory('f', [worker('a')]), [plan('a', { sequenceId: 's1' })], []).lanes[0].columns.inProgress[0];
  const queued = buildFactoryBoard(factory('f'), [plan('q', { sequenceId: 's1' })], []).lanes[0].columns.queued[0];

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
