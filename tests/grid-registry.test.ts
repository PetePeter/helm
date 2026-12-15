import { describe, expect, it, vi } from 'vitest';
import { GridRegistry } from '../src/session/grid-registry';

describe('GridRegistry ownership', () => {
  it('places every opened session in the new grid, in the order given', () => {
    const reg = new GridRegistry();
    const { gridId } = reg.open(['a', 'b', 'c']);

    expect(reg.placementOf('a')).toEqual({ kind: 'grid', gridId });
    expect(reg.placementOf('zzz')).toEqual({ kind: 'main' });
    expect(reg.snapshot().grids).toEqual([
      { id: gridId, name: `Grid ${gridId}`, sessionIds: ['a', 'b', 'c'], inMain: [] },
    ]);
  });

  it('numbers grids upward and never reuses a closed grid id', () => {
    const reg = new GridRegistry();
    const first = reg.open(['a']).gridId;
    reg.closeGrid(first);
    const second = reg.open(['a']).gridId;
    expect(second).toBeGreaterThan(first);
  });

  it('keeps a pulled-back session as a placeholder member instead of dropping it', () => {
    const reg = new GridRegistry();
    const { gridId } = reg.open(['a', 'b']);

    expect(reg.pullToMain('a')).toBe(true);

    expect(reg.placementOf('a')).toEqual({ kind: 'main' });
    expect(reg.gridOf('a')).toBe(gridId);
    expect(reg.snapshot().grids[0]).toMatchObject({ sessionIds: ['a', 'b'], inMain: ['a'] });
    expect(reg.placedSessionIds()).toEqual(['b']);
  });

  it('refuses to pull a session that is not placed, or take back one that is not a placeholder', () => {
    const reg = new GridRegistry();
    reg.open(['a']);
    expect(reg.pullToMain('nobody')).toBe(false);
    expect(reg.returnToGrid('a')).toBe(false);
    expect(reg.pullToMain('a')).toBe(true);
    expect(reg.pullToMain('a')).toBe(false);
  });

  it('takes a placeholder back into its tile', () => {
    const reg = new GridRegistry();
    const { gridId } = reg.open(['a']);
    reg.pullToMain('a');

    expect(reg.returnToGrid('a')).toBe(true);
    expect(reg.placementOf('a')).toEqual({ kind: 'grid', gridId });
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

  it('removes a grid that loses its last member to a newer grid', () => {
    const reg = new GridRegistry();
    const g1 = reg.open(['a']).gridId;

    const result = reg.open(['a', 'b']);

    expect(result.closedGrids).toEqual([g1]);
    expect(reg.snapshot().grids.map(g => g.id)).toEqual([result.gridId]);
  });

  it('rejects an empty grid', () => {
    expect(() => new GridRegistry().open([])).toThrow();
  });

  it('collapses duplicate ids so a session is one tile', () => {
    const reg = new GridRegistry();
    reg.open(['a', 'a', 'b']);
    expect(reg.snapshot().grids[0].sessionIds).toEqual(['a', 'b']);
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

  it('announces the restored state', () => {
    const reg = new GridRegistry();
    reg.open(['a']);
    const restore = reg.checkpoint();
    reg.open(['a', 'b']);
    const seen = vi.fn();
    reg.on('changed', seen);
    restore();
    expect(seen).toHaveBeenCalledTimes(1);
    expect(seen.mock.lastCall![0].grids[0].sessionIds).toEqual(['a']);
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

  it('closing an unknown grid is a no-op', () => {
    expect(new GridRegistry().closeGrid(99)).toEqual([]);
  });

  it('removes a closed session from its grid at once', () => {
    const reg = new GridRegistry();
    const { gridId } = reg.open(['a', 'b']);

    const result = reg.removeSession('a');

    expect(result).toEqual({ gridId, wasPlaced: true, gridClosed: false });
    expect(reg.snapshot().grids[0].sessionIds).toEqual(['b']);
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

  it('ignores sessions that were never in a grid', () => {
    expect(new GridRegistry().removeSession('a')).toBeNull();
  });
});

describe('GridRegistry change events', () => {
  it('emits a fresh snapshot on every change, none on a refused one', () => {
    const reg = new GridRegistry();
    const seen = vi.fn();
    reg.on('changed', seen);

    reg.open(['a', 'b']);
    reg.pullToMain('a');
    reg.pullToMain('a');
    reg.returnToGrid('a');
    reg.removeSession('b');

    expect(seen).toHaveBeenCalledTimes(4);
    expect(seen.mock.lastCall![0].grids[0].sessionIds).toEqual(['a']);
  });
});
