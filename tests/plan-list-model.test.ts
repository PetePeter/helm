import { describe, expect, it } from 'vitest';
import type { PlanItem, PlanSequence } from '../src/types/plan.js';
import {
  allFoldKeys, buildOutline, buildPlanGraph, layoutFocus, sequenceFoldKey, statusGroups,
} from '../renderer/plans/plan-list-model.js';

const plan = (id: string, status: PlanItem['status'], sequenceId?: string): PlanItem =>
  ({ id, dirPath: 'd', title: id, description: '', status, sequenceId, createdAt: 0, updatedAt: 0 } as PlanItem);
const seq = (id: string, order: number): PlanSequence =>
  ({ id, dirPath: 'd', title: `Seq ${id}`, missionStatement: '', order, createdAt: 0, updatedAt: 0 });

// a → b → c (all in S1), b → x (x in S2), y unsequenced
const items = [plan('a', 'done', 'S1'), plan('b', 'coding', 'S1'), plan('c', 'planning', 'S1'), plan('x', 'ready', 'S2'), plan('y', 'ready')];
const deps = [{ fromId: 'a', toId: 'b' }, { fromId: 'b', toId: 'c' }, { fromId: 'b', toId: 'x' }];
const graph = buildPlanGraph(items, deps, [seq('S2', 1), seq('S1', 0)]);

describe('plan list model', () => {

  it('orders status groups active-first and drops empty ones', () => {
    expect(statusGroups(items).map(g => g.status)).toEqual(['coding', 'ready', 'planning', 'done']);
  });

  it('boxes the outline by sequence order, nests by in-sequence blocker, ends with no-sequence', () => {
    const rows = buildOutline(graph, items, new Set(), null);
    expect(rows.map(r => r.kind === 'sequence' ? `#${r.sequence?.id ?? '-'}` : `${'.'.repeat(r.depth)}${r.item.id}`))
      .toEqual(['#S1', 'a', '.b', '..c', '#S2', 'x', '#-', 'y']);
    const head = rows[0];
    expect(head.kind === 'sequence' && [head.done, head.total]).toEqual([1, 3]);
  });

  it('folding a sequence box hides its members and flags a hidden selection', () => {
    const rows = buildOutline(graph, items, new Set([sequenceFoldKey('S2')]), 'b');
    const box = rows.find(r => r.key === sequenceFoldKey('S2'))!;
    expect(box.kind === 'sequence' && box.holdsSelection).toBe(true);
    expect(rows.some(r => r.key === 'x')).toBe(false);
    expect(allFoldKeys(rows)).toEqual([sequenceFoldKey('S1'), 'a', 'b', sequenceFoldKey('S2'), sequenceFoldKey(null)]);
  });

  it('keeps the exact outline of a mixed set: folds, second blockers, filtered blockers, dangling sequence, cycle', () => {
    const mixed = [
      plan('late', 'ready', 'S1'), // listed before its blocker, still nests under it
      plan('root', 'done', 'S1'), plan('second', 'coding', 'S1'), plan('two', 'planning', 'S1'),
      plan('fold', 'coding', 'S1'), plan('kid', 'done', 'S1'), plan('grandkid', 'ready', 'S1'),
      plan('hiddenBlocker', 'done', 'S1'), plan('freed', 'ready', 'S1'),
      plan('ring1', 'planning', 'S1'), plan('ring2', 'planning', 'S1'), plan('offRing', 'planning', 'S1'),
      plan('elsewhere', 'ready', 'S2'), plan('dangling', 'ready', 'gone'), plan('loose', 'done'),
    ];
    const links = [
      ['root', 'late'], ['root', 'two'], ['second', 'two'], ['fold', 'kid'], ['kid', 'grandkid'], ['hiddenBlocker', 'freed'],
      ['ring1', 'ring2'], ['ring2', 'ring1'], ['ring1', 'offRing'], ['two', 'elsewhere'], ['dangling', 'loose'],
    ].map(([fromId, toId]) => ({ fromId, toId }));
    const mixedGraph = buildPlanGraph(mixed, links, [seq('S2', 1), seq('S1', 0), seq('empty', 2)]);
    const visible = mixed.filter(item => item.id !== 'hiddenBlocker');

    const rows = buildOutline(mixedGraph, visible, new Set(['fold']), 'grandkid').map(r => r.kind === 'sequence'
      ? `#${r.sequence?.id ?? '-'} ${r.done}/${r.total}`
      : `${'.'.repeat(r.depth)}${r.item.id}${r.folded ? ` folded ${r.hidden}/${r.hiddenOpen} ${r.holdsSelection}` : ''}${r.alsoAfter.length ? ` also ${r.alsoAfter}` : ''}`);

    // The ring and the plan hanging off it have no root, so the outline has never listed them.
    expect(rows).toEqual([
      '#S1 3/12', 'root', '.late', '.two also second', 'second', 'fold folded 2/1 true', 'freed',
      '#S2 0/1', 'elsewhere',
      '#- 1/2', 'dangling', '.loose',
    ]);
  });

  it('reads blocker lists in proportion to the number of plans, not its square', () => {
    const readsFor = (n: number): number => {
      const many = Array.from({ length: n }, (_, i) => plan(`p${i}`, 'ready'));
      const g = buildPlanGraph(many, many.slice(1).map((p, i) => ({ fromId: `p${i - (i % 5)}`, toId: p.id })), []);
      let reads = 0;
      const after = g.after;
      const counted = { ...g, after: { get: (id: string) => { reads++; return after.get(id); } } as typeof after };
      expect(buildOutline(counted, many, new Set(), null)).toHaveLength(n + 1);
      return reads;
    };
    expect(readsFor(200)).toBeLessThanOrEqual(readsFor(100) * 2.5);
  });

  it('lays the focus graph out in one lane per sequence', () => {
    const layout = layoutFocus(graph, new Set(['a', 'b', 'c', 'x']));
    expect(layout.lanes.map(l => l.sequence?.id)).toEqual(['S1', 'S2']);
    const pos = Object.fromEntries(layout.nodes.map(n => [n.id, n]));
    expect(pos.a.x).toBeLessThan(pos.b.x);
    expect(pos.x.y).toBeGreaterThan(pos.c.y);
    expect(layout.edges).toHaveLength(3);
  });
});
