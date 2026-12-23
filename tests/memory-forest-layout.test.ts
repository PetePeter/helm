/**
 * Forest layout — the whole session graph on one canvas.
 *
 * The rooted layout in memory-graph-layout could only ever draw what was
 * reachable from a selected root, so an unlinked memory was invisible and the
 * sidebar list was the only way to reach it.
 */

import { describe, expect, it } from 'vitest';
import type { MemoryForest, MemorySummary } from '../src/types/memory.js';
import { buildMemoryForestLayout } from '../renderer/memories/memory-graph-layout.js';

const summary = (id: string): MemorySummary => ({
  id,
  tldr: `summary ${id}`,
  createdAt: 1,
  updatedAt: 1,
  attachmentCount: 0,
});

function forest(ids: string[], edges: Array<[string, string]>): MemoryForest {
  return {
    records: ids.map(summary),
    edges: edges.map(([fromId, toId]) => ({ fromId, toId })),
  };
}

describe('memory forest layout', () => {

  // Two unrelated clusters must not be drawn on top of each other.
  it('gives every node a distinct position across disconnected clusters', () => {
    const layout = buildMemoryForestLayout(
      forest(['a', 'b', 'c', 'd'], [['a', 'b'], ['c', 'd']]),
    );

    const positions = layout.nodes.map((node) => `${node.x},${node.y}`);
    expect(new Set(positions).size).toBe(positions.length);
  });

  // Depth is the LONGEST path to a node, not the first one found. With a->b,
  // b->c and a->c, `c` must sit past `b` or the a->c edge would point backwards.
  it('ranks a node past every one of its ancestors', () => {
    const layout = buildMemoryForestLayout(
      forest(['a', 'b', 'c'], [['a', 'b'], ['b', 'c'], ['a', 'c']]),
    );
    const depthOf = (id: string) => layout.nodes.find((node) => node.id === id)!.depth;

    expect(depthOf('a')).toBe(0);
    expect(depthOf('b')).toBe(1);
    expect(depthOf('c')).toBe(2);
  });

  it('terminates on a cycle', () => {
    const layout = buildMemoryForestLayout(
      forest(['a', 'b', 'c'], [['a', 'b'], ['b', 'c'], ['c', 'a']]),
    );

    expect(layout.nodes).toHaveLength(3);
    expect(layout.edges).toHaveLength(3);
  });
});
