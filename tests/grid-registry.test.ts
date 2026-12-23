import { describe, expect, it } from 'vitest';
import { GridRegistry } from '../src/session/grid-registry';

describe('GridRegistry ownership', () => {
  it('refuses to pull a session that is not placed, or take back one that is not a placeholder', () => {
    const reg = new GridRegistry();
    reg.open(['a']);
    expect(reg.pullToMain('nobody')).toBe(false);
    expect(reg.returnToGrid('a')).toBe(false);
    expect(reg.pullToMain('a')).toBe(true);
    expect(reg.pullToMain('a')).toBe(false);
  });

  it('moves a session out of an older grid when a new grid opens with it', () => {
    const reg = new GridRegistry();
    const g1 = reg.open(['a', 'b']).gridId;

    const result = reg.open(['b', 'c']);

    expect(result.stolenFromGrids).toEqual(['b']);
    expect(reg.gridOf('b')).toBe(result.gridId);
    expect(reg.snapshot().grids.find(g => g.id === g1)?.sessionIds).toEqual(['a']);
  });

  it('does not report a placeholder as stolen: its terminal was already in main', () => {
    const reg = new GridRegistry();
    reg.open(['a', 'b']);
    reg.pullToMain('a');

    const result = reg.open(['a', 'c']);

    expect(result.stolenFromGrids).toEqual([]);
  });
});

describe('GridRegistry checkpoint', () => {
  it('puts every session back where it was, placeholders and emptied grids included', () => {
    const reg = new GridRegistry();
    const g1 = reg.open(['a', 'b']).gridId;
    const g2 = reg.open(['c']).gridId;
    reg.pullToMain('b');
    const before = reg.snapshot();

    const restore = reg.checkpoint();
    reg.open(['a', 'b', 'c']);
    expect(reg.snapshot().grids.map(g => g.id)).not.toContain(g1);
    restore();

    expect(reg.snapshot()).toEqual(before);
    expect(reg.placementOf('a')).toEqual({ kind: 'grid', gridId: g1 });
    expect(reg.placementOf('b')).toEqual({ kind: 'main' });
    expect(reg.gridOf('c')).toBe(g2);
  });

  it('never reuses the id of the grid it undid', () => {
    const reg = new GridRegistry();
    const restore = reg.checkpoint();
    const undone = reg.open(['a']).gridId;
    restore();
    expect(reg.open(['a']).gridId).toBeGreaterThan(undone);
  });
});

describe('GridRegistry return-on-close', () => {
  it('returns only the placed sessions when a grid closes', () => {
    const reg = new GridRegistry();
    const { gridId } = reg.open(['a', 'b', 'c']);
    reg.pullToMain('b');

    expect(reg.closeGrid(gridId)).toEqual(['a', 'c']);

    expect(reg.snapshot().grids).toEqual([]);
    expect(reg.placementOf('a')).toEqual({ kind: 'main' });
    expect(reg.gridOf('b')).toBeUndefined();
  });

  it('reports the grid closed when its last session goes', () => {
    const reg = new GridRegistry();
    reg.open(['a']);
    expect(reg.removeSession('a')).toMatchObject({ gridClosed: true });
    expect(reg.snapshot().grids).toEqual([]);
  });

  it('marks a removed placeholder as not placed, so nothing is handed back', () => {
    const reg = new GridRegistry();
    reg.open(['a', 'b']);
    reg.pullToMain('a');
    expect(reg.removeSession('a')).toMatchObject({ wasPlaced: false, gridClosed: false });
  });
});

