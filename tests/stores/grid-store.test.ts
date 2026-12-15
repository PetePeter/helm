import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useGridStore } from '../../renderer/stores/grid';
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
    expect(grid.zoomToast).toMatchObject({ font: 10, perPage: 20, fromPerPage: 9, fromFont: 14 });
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
