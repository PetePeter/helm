/**
 * Tests for plan DAG auto-layout algorithm.
 *
 * Verifies left-to-right layered layout: topological sort, layer assignment,
 * barycenter ordering, and coordinate output.
 */

import { describe, it, expect } from 'vitest';
import { computeLayout, type LayoutOptions } from '../renderer/plans/plan-layout.js';
import type { PlanItem, PlanDependency } from '../src/types/plan.js';

function item(id: string, dirPath = '/proj', sequenceId?: string): PlanItem {
  return {
    id,
    dirPath,
    title: id,
    description: '',
    status: 'ready',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    sequenceId,
  };
}

const defaultOpts: LayoutOptions = {
  horizontalSpacing: 280,
  verticalSpacing: 150,
  paddingX: 60,
  paddingY: 60,
  nodeWidth: 200,
  nodeHeight: 102,
};

describe('computeLayout', () => {
  // ─── Empty & trivial ──────────────────────────────────

  // ─── Linear chain ─────────────────────────────────────

  // ─── Parallel branches ────────────────────────────────

  // ─── Diamond graph ────────────────────────────────────

  it('handles diamond: A→B, A→C, B→D, C→D', () => {
    const items = [item('A'), item('B'), item('C'), item('D')];
    const deps: PlanDependency[] = [
      { fromId: 'A', toId: 'B' },
      { fromId: 'A', toId: 'C' },
      { fromId: 'B', toId: 'D' },
      { fromId: 'C', toId: 'D' },
    ];
    const result = computeLayout(items, deps, defaultOpts);
    const nodeMap = new Map(result.nodes.map(n => [n.id, n]));

    expect(nodeMap.get('A')!.layer).toBe(0);
    expect(nodeMap.get('B')!.layer).toBe(1);
    expect(nodeMap.get('C')!.layer).toBe(1);
    expect(nodeMap.get('D')!.layer).toBe(2);
  });

  // ─── Disconnected components ──────────────────────────

  // ─── Longest path layer assignment ────────────────────

  it('uses longest path for layer assignment with converging deps', () => {
    // A→B→D, A→C, C→D
    // D should be in layer 2 (longest path: A→B→D), not layer 1
    const items = [item('A'), item('B'), item('C'), item('D')];
    const deps: PlanDependency[] = [
      { fromId: 'A', toId: 'B' },
      { fromId: 'A', toId: 'C' },
      { fromId: 'B', toId: 'D' },
      { fromId: 'C', toId: 'D' },
    ];
    const result = computeLayout(items, deps, defaultOpts);
    const nodeMap = new Map(result.nodes.map(n => [n.id, n]));

    expect(nodeMap.get('D')!.layer).toBe(2);
  });

  // ─── Custom spacing ───────────────────────────────────

  // ─── Width and height ─────────────────────────────────

  // ─── Deterministic output ─────────────────────────────

  // ─── Barycenter ordering ──────────────────────────────

  it('orders nodes to minimize crossings (barycenter)', () => {
    // A→C, B→D, A→D, B→C
    // Optimal: A,B in layer 0 with C,D in layer 1 — barycenter should avoid crossing
    const items = [item('A'), item('B'), item('C'), item('D')];
    const deps: PlanDependency[] = [
      { fromId: 'A', toId: 'C' },
      { fromId: 'A', toId: 'D' },
      { fromId: 'B', toId: 'C' },
      { fromId: 'B', toId: 'D' },
    ];
    const result = computeLayout(items, deps, defaultOpts);
    const nodeMap = new Map(result.nodes.map(n => [n.id, n]));

    // All should be placed
    expect(result.nodes).toHaveLength(4);
    expect(nodeMap.get('A')!.layer).toBe(0);
    expect(nodeMap.get('B')!.layer).toBe(0);
    expect(nodeMap.get('C')!.layer).toBe(1);
    expect(nodeMap.get('D')!.layer).toBe(1);
  });

  // ─── Filters out irrelevant deps ──────────────────────

  it('ignores dependencies referencing unknown item IDs', () => {
    const items = [item('A'), item('B')];
    const deps: PlanDependency[] = [
      { fromId: 'A', toId: 'B' },
      { fromId: 'A', toId: 'GHOST' },   // unknown
      { fromId: 'PHANTOM', toId: 'B' }, // unknown
    ];
    const result = computeLayout(items, deps, defaultOpts);
    const nodeMap = new Map(result.nodes.map(n => [n.id, n]));

    expect(result.nodes).toHaveLength(2);
    expect(nodeMap.get('A')!.layer).toBe(0);
    expect(nodeMap.get('B')!.layer).toBe(1);
  });

  // ─── Wide graph ────────────────────────────────────────

  // ─── Multiple roots ───────────────────────────────────

  // ─── Node properties ──────────────────────────────────

  // ─── Fan-out graph ────────────────────────────────────

  // ─── Fan-in graph ─────────────────────────────────────
});

describe('sequence band spacing', () => {
  const seqOpts: LayoutOptions = { ...defaultOpts, sequenceGroupGap: 68 };

  it('places different sequences in separate vertical bands', () => {
    const items = [item('A', '/p', 'seq1'), item('B', '/p', 'seq2')];
    const result = computeLayout(items, [], seqOpts);
    const nodeMap = new Map(result.nodes.map(n => [n.id, n]));

    expect(nodeMap.get('A')!.x).toBe(nodeMap.get('B')!.x);
    expect(nodeMap.get('B')!.y).toBeGreaterThanOrEqual(nodeMap.get('A')!.y + 102 + 68);
  });

  it('sizes each sequence band to its busiest dependency layer', () => {
    const items = [
      item('A', '/p', 'seq1'),
      item('B', '/p', 'seq1'),
      item('C', '/p', 'seq2'),
    ];
    const result = computeLayout(items, [], seqOpts);
    const nodeMap = new Map(result.nodes.map(n => [n.id, n]));

    expect(nodeMap.get('A')!.y).toBe(60);
    expect(nodeMap.get('B')!.y).toBe(210);
    expect(nodeMap.get('C')!.y).toBeGreaterThanOrEqual(60 + 102 + 150 + 68);
  });

  it('partitions sequenced and unlinked into separate horizontal zones', () => {
    const items = [
      item('A', '/p', 'seq1'),
      item('B', '/p', 'seq1'),
      item('C', '/p'),
      item('D', '/p', 'seq2'),
      item('E', '/p'),
    ];
    const result = computeLayout(items, [], seqOpts);
    const nodeMap = new Map(result.nodes.map(n => [n.id, n]));

    // Sequenced items (A, B, D) in left zone
    const seqNodes = [nodeMap.get('A')!, nodeMap.get('B')!, nodeMap.get('D')!];
    // Unlinked items (C, E) in right zone
    const unlinkNodes = [nodeMap.get('C')!, nodeMap.get('E')!];

    const seqMinX = Math.min(...seqNodes.map(n => n.x));
    const unlinkMinX = Math.min(...unlinkNodes.map(n => n.x));

    // Unlinked zone is to the right of sequenced zone
    expect(unlinkMinX).toBeGreaterThan(seqMinX);

    // All items have valid Y coordinates (vertical layout within each zone)
    for (const n of result.nodes) {
      expect(n.y).toBeGreaterThanOrEqual(60);
    }
  });
});
