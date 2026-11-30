import { describe, expect, it } from 'vitest';
import type { PlanItem, PlanSequence } from '../src/types/plan.js';
import {
  allFoldKeys, buildOutline, buildPlanGraph, chainOf, layoutFocus, sequenceFoldKey, statusGroups,
} from '../renderer/plans/plan-list-model.js';

const plan = (id: string, status: PlanItem['status'], sequenceId?: string): PlanItem =>
  ({ id, dirPath: 'd', title: id, description: '', status, sequenceId, createdAt: 0, updatedAt: 0 } as PlanItem);
const seq = (id: string, order: number): PlanSequence =>
  ({ id, dirPath: 'd', title: `Seq ${id}`, missionStatement: '', sharedMemory: '', order, createdAt: 0, updatedAt: 0 });

// a → b → c (all in S1), b → x (x in S2), y unsequenced
const items = [plan('a', 'done', 'S1'), plan('b', 'coding', 'S1'), plan('c', 'planning', 'S1'), plan('x', 'ready', 'S2'), plan('y', 'ready')];
const deps = [{ fromId: 'a', toId: 'b' }, { fromId: 'b', toId: 'c' }, { fromId: 'b', toId: 'x' }];
const graph = buildPlanGraph(items, deps, [seq('S2', 1), seq('S1', 0)]);

describe('plan list model', () => {
  it('walks the chain both ways', () => {
    const { up, down } = chainOf(graph, 'b');
    expect([...up]).toEqual(['a']);
    expect([...down].sort()).toEqual(['c', 'x']);
  });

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

  it('folding a branch counts hidden + open plans and flags a hidden selection', () => {
    const rows = buildOutline(graph, items, new Set(['a']), 'c');
    const a = rows.find(r => r.key === 'a')!;
    expect(a.kind === 'plan' && [a.folded, a.hidden, a.hiddenOpen, a.holdsSelection]).toEqual([true, 2, 2, true]);
    expect(rows.some(r => r.key === 'c')).toBe(false);
  });

  it('folding a sequence box hides its members and flags a hidden selection', () => {
    const rows = buildOutline(graph, items, new Set([sequenceFoldKey('S2')]), 'b');
    const box = rows.find(r => r.key === sequenceFoldKey('S2'))!;
    expect(box.kind === 'sequence' && box.holdsSelection).toBe(true);
    expect(rows.some(r => r.key === 'x')).toBe(false);
    expect(allFoldKeys(rows)).toEqual([sequenceFoldKey('S1'), 'a', 'b', sequenceFoldKey('S2'), sequenceFoldKey(null)]);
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
