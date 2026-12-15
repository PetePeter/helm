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

  it('pages a stable list and shows a letterable first page', () => {
    const grid = openGrid();
    expect(grid.view.tileIds).toEqual(['a', 'b', 'c', 'd']);
    expect(grid.view.pages).toBe(2);
  });

  it('opens with nobody holding the keyboard', () => {
    expect(openGrid().ownerId).toBeNull();
  });

  it('focusing a tile on another page flips to that page and gives it the keyboard', () => {
    const grid = openGrid();
    grid.focusTile('f');
    expect(grid.ownerId).toBe('f');
    expect(grid.view.page).toBe(1);
  });

  it('refuses to focus a placeholder or a hidden tile', () => {
    const grid = openGrid();
    grid.setSnapshot(snapshot(ids, ['b']));
    grid.focusTile('b');
    grid.toggleChipById('c');
    grid.focusTile('c');
    expect(grid.ownerId).toBeNull();
  });

  it('hiding the keyboard owner takes the keyboard away rather than handing it on', () => {
    const grid = openGrid();
    grid.focusTile('a');
    grid.toggleChipById('a');
    expect(grid.ownerId).toBeNull();
  });

  it('a session that closes leaves its tile, its chip and the keyboard at once', () => {
    const grid = openGrid();
    grid.focusTile('b');
    grid.toggleChipById('c');

    grid.setSnapshot(snapshot(ids.filter(id => id !== 'b' && id !== 'c')));

    expect(grid.ownerId).toBeNull();
    expect(grid.hidden.has('c')).toBe(false);
    expect(grid.memberIds).not.toContain('b');
    expect(grid.view.tileIds).toEqual(['a', 'd', 'e', 'f']);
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

  it('maximising shows one tile and keeps the keyboard on it; the same call restores', () => {
    const grid = openGrid();
    grid.toggleMaximise('c');
    expect(grid.view.tileIds).toEqual(['c']);
    expect(grid.ownerId).toBe('c');
    grid.toggleMaximise('c');
    expect(grid.view.tileIds).toEqual(['a', 'b', 'c', 'd']);
  });

  it('hiding the maximised tile restores the grid', () => {
    const grid = openGrid();
    grid.toggleMaximise('c');
    grid.toggleChipById('c');
    expect(grid.maximisedId).toBeNull();
  });

  it('zoom changes tiles per page and reports before and after', () => {
    const grid = useGridStore();
    grid.setInfo({ id: 1, name: 'Grid 1', font: null });
    grid.setArea(2544, 1320);
    grid.setSnapshot(snapshot(Array.from({ length: 14 }, (_, i) => `s${i}`)));
    expect(grid.view.layout.perPage).toBe(9);

    for (let i = 0; i < 4; i++) grid.zoom(-1);

    expect(grid.font).toBe(10);
    expect(grid.view.pages).toBe(1);
    expect(grid.zoomToast).toMatchObject({ font: 10, perPage: 16, fromPerPage: 9, fromFont: 14 });
  });

  it('zoom stops at the font limits and reports nothing when nothing changed', () => {
    const grid = openGrid();
    grid.setFont(24);
    expect(grid.zoom(1)).toBeNull();
    grid.setFont(8);
    expect(grid.zoom(-1)).toBeNull();
  });

  it('restores the remembered monitor font when the window opens', () => {
    const grid = useGridStore();
    grid.setInfo({ id: 1, name: 'Grid 1', font: 11 });
    expect(grid.font).toBe(11);
  });

  it('chip keys follow bar order and do nothing for a placeholder', () => {
    const grid = openGrid();
    grid.setSnapshot(snapshot(ids, ['b']));
    grid.toggleChipAt(0);
    grid.toggleChipAt(1);
    expect([...grid.hidden]).toEqual(['a']);
  });

  it('shift+click on a chip shows only that tile', () => {
    const grid = openGrid();
    grid.soloChipById('e');
    expect(grid.view.visibleIds).toEqual(['e']);
  });

  it('knows its grid is gone when the snapshot no longer lists it', () => {
    const grid = openGrid();
    grid.setSnapshot({ grids: [] });
    expect(grid.grid).toBeNull();
    expect(grid.memberIds).toEqual([]);
  });
});

describe('grid store: gamepad', () => {
  beforeEach(() => { setActivePinia(createPinia()); setPadFocusedGridId(null); });

  it('starts with no cursor, in cursor mode, and a window that does not own the pad', () => {
    const grid = openGrid();
    expect(grid.padCursor).toBeNull();
    expect(grid.padMode).toBe('cursor');
    expect(grid.padActive).toBe(false);
  });

  it('owns the pad only while this grid is the focused one', () => {
    const grid = openGrid();
    setPadFocusedGridId(1);
    expect(grid.padActive).toBe(true);
    setPadFocusedGridId(2);
    expect(grid.padActive).toBe(false);
    setPadFocusedGridId(null);
    expect(grid.padActive).toBe(false);
  });

  it('the first press places the cursor on the first tile, later ones walk the 2x2 page', () => {
    const grid = openGrid();
    grid.padMove('right');
    expect(grid.padCursor).toBe('a');
    grid.padMove('right');
    expect(grid.padCursor).toBe('b');
    grid.padMove('down');
    expect(grid.padCursor).toBe('d');
    grid.padMove('down');
    expect(grid.padCursor).toBe('d');
  });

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

  it('paging with the pad before a cursor exists does not invent one', () => {
    const grid = openGrid();
    grid.padPage(1);
    expect(grid.view.page).toBe(1);
    expect(grid.padCursor).toBeNull();
  });

  it('does not page while a tile is maximised', () => {
    const grid = openGrid();
    grid.padMove('down');
    grid.padMaximise();
    grid.padPage(1);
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

  it('A with no cursor does nothing, and A on a placeholder does not take the keyboard', () => {
    const grid = openGrid();
    grid.padFocus();
    expect(grid.ownerId).toBeNull();

    grid.setSnapshot(snapshot(ids, ['b']));
    grid.padMove('down');
    grid.padMove('right');
    expect(grid.padCursor).toBe('b');
    grid.padFocus();
    expect(grid.ownerId).toBeNull();
  });

  it('a tile focused with the mouse is the pad target, and the cursor follows it', () => {
    const grid = openGrid();
    grid.focusTile('c');
    expect(grid.padMode).toBe('focused');
    expect(grid.padCursor).toBe('c');
    grid.padUnfocus();
    expect(grid.padCursor).toBe('c');
  });

  it('B with nothing focused does nothing', () => {
    const grid = openGrid();
    grid.padMove('down');
    grid.padUnfocus();
    expect(grid.padCursor).toBe('a');
    expect(grid.ownerId).toBeNull();
  });

  it('Y maximises the cursor tile without taking the keyboard, and Y again restores', () => {
    const grid = openGrid();
    grid.padMove('down');
    grid.padMove('right');
    grid.padMaximise();
    expect(grid.view.tileIds).toEqual(['b']);
    expect(grid.ownerId).toBeNull();
    expect(grid.padMode).toBe('cursor');
    expect(grid.padCursor).toBe('b');

    grid.padMaximise();
    expect(grid.view.tileIds).toEqual(['a', 'b', 'c', 'd']);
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

  it('X never hides the last shown tile, so the pad cannot empty the grid', () => {
    const grid = useGridStore();
    grid.setInfo({ id: 1, name: 'Grid 1', font: null });
    grid.setArea(1904, 960);
    grid.setSnapshot(snapshot(['a', 'b']));
    grid.padMove('down');
    grid.padHide();
    expect(grid.view.tileIds).toEqual(['b']);
    grid.padHide();
    expect(grid.view.tileIds).toEqual(['b']);
    expect(grid.padCursor).toBe('b');
  });

  it('X on a placeholder changes nothing', () => {
    const grid = openGrid();
    grid.setSnapshot(snapshot(ids, ['a']));
    grid.padMove('down');
    expect(grid.padCursor).toBe('a');
    grid.padHide();
    expect(grid.hidden.size).toBe(0);
  });

  it('the cursor is gone when its tile leaves the page, and the next press re-places it', () => {
    const grid = openGrid();
    grid.padMove('down');
    grid.padMove('right');
    grid.setPage(1);
    expect(grid.padCursor).toBeNull();
    grid.padMove('left');
    expect(grid.padCursor).toBe('e');
  });
});
