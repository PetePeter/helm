import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useGridStore } from '../../renderer/stores/grid';
import { setPadFocusedGridId } from '../../renderer/grid/pad-focus';
import type { GridSnapshot } from '../../src/types/grid';

const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

function snapshot(sessionIds = ids, inMain: string[] = []): GridSnapshot {
  return { grids: [{ id: 1, name: 'Grid 1', sessionIds, inMain }] };
}

/** A 1920x1080 window: 2x2 tiles per page at 14px. */
function openGrid() {
  const grid = useGridStore();
  grid.setInfo({ id: 1, name: 'Grid 1', font: null });
  grid.setArea(1904, 960);
  grid.setSnapshot(snapshot());
  return grid;
}

describe('grid store', () => {
  beforeEach(() => { setActivePinia(createPinia()); });

  it('hiding the keyboard owner takes the keyboard away rather than handing it on', () => {
    const grid = openGrid();
    grid.focusTile('a');
    grid.toggleChipById('a');
    expect(grid.ownerId).toBeNull();
  });

  it('a tile sent back to main can no longer hold the keyboard or stay maximised', () => {
    const grid = openGrid();
    grid.toggleMaximise('b');
    expect(grid.ownerId).toBe('b');

    grid.setSnapshot(snapshot(ids, ['b']));

    expect(grid.ownerId).toBeNull();
    expect(grid.maximisedId).toBeNull();
    expect(grid.view.tileIds).toEqual(['a', 'b', 'c', 'd']);
  });

  it('clamps the page when the grid shrinks to one page', () => {
    const grid = openGrid();
    grid.setPageBy(1);
    expect(grid.view.page).toBe(1);
    grid.setSnapshot(snapshot(['a', 'b']));
    expect(grid.page).toBe(0);
  });
});

describe('grid store: gamepad', () => {
  beforeEach(() => { setActivePinia(createPinia()); setPadFocusedGridId(null); });

  it('LB/RB page without wrapping and keep the cursor in its slot', () => {
    const grid = openGrid();
    grid.padMove('down');
    grid.padMove('right');
    grid.padMove('down');
    expect(grid.padCursor).toBe('d');

    grid.padPage(1);
    expect(grid.view.page).toBe(1);
    expect(grid.padCursor).toBe('h');

    grid.padPage(1);
    expect(grid.view.page).toBe(1);
    grid.padPage(-1);
    expect(grid.view.page).toBe(0);
    expect(grid.padCursor).toBe('d');
    grid.padPage(-1);
    expect(grid.view.page).toBe(0);
  });

  it('A on a tile gives it the keyboard like a click, and B hands the cursor back where it was', () => {
    const grid = openGrid();
    grid.padMove('down');
    grid.padMove('right');
    grid.padFocus();
    expect(grid.ownerId).toBe('b');
    expect(grid.padMode).toBe('focused');

    grid.padUnfocus();
    expect(grid.ownerId).toBeNull();
    expect(grid.padMode).toBe('cursor');
    expect(grid.padCursor).toBe('b');
  });

  it('X hides the cursor tile and moves the cursor to the tile that took its place', () => {
    const grid = openGrid();
    grid.padMove('down');
    grid.padMove('right');
    grid.padHide();
    expect(grid.hidden.has('b')).toBe(true);
    expect(grid.view.tileIds).toEqual(['a', 'c', 'd', 'e']);
    expect(grid.padCursor).toBe('c');
  });
});
