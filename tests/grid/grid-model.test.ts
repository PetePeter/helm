import { describe, expect, it } from 'vitest';
import {
  deriveGridView, hideAll, pageBy, pageOfTile, showAll, soloChip, toggleChip, toggleChipByIndex, zoomBy,
  type GridViewState,
} from '../../renderer/grid/grid-model';

/** A 1920x1080 window's tile area (2x2 per page at 14px). */
function state(over: Partial<GridViewState> = {}): GridViewState {
  return {
    memberIds: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
    inMain: new Set(),
    hidden: new Set(),
    page: 0,
    maximisedId: null,
    font: 14,
    areaWidth: 1904,
    areaHeight: 960,
    ...over,
  };
}

describe('deriveGridView', () => {
  it('shows the first page of a stable list and counts the pages', () => {
    const view = deriveGridView(state());
    expect(view).toMatchObject({ tileIds: ['a', 'b', 'c', 'd'], pages: 2, page: 0, cols: 2, rows: 2 });
  });

  it('pulls the next tile up when one is hidden, and keeps order when it comes back', () => {
    const hidden = toggleChip(state(), 'c');
    expect(deriveGridView(state({ hidden })).tileIds).toEqual(['a', 'b', 'd', 'e']);
    expect(deriveGridView(state({ hidden: toggleChip(state({ hidden }), 'c') })).tileIds).toEqual(['a', 'b', 'c', 'd']);
  });

  it('drops the pager when hidden tiles bring it down to one page', () => {
    const view = deriveGridView(state({ hidden: new Set(['e', 'f', 'g', 'h']) }));
    expect(view.pages).toBe(1);
  });

  it('clamps the current page when the page count shrinks', () => {
    const view = deriveGridView(state({ page: 1, hidden: new Set(['e', 'f', 'g', 'h']) }));
    expect(view.page).toBe(0);
  });

  it('grows the tiles of a partial page to fill the area', () => {
    const view = deriveGridView(state({ page: 1, hidden: new Set(['g', 'h']) }));
    expect(view.tileIds).toEqual(['e', 'f']);
    expect({ cols: view.cols, rows: view.rows }).toEqual({ cols: 2, rows: 1 });
  });

  it('keeps a placeholder tile in its slot', () => {
    const view = deriveGridView(state({ inMain: new Set(['b']) }));
    expect(view.tileIds).toContain('b');
    expect(view.inMainCount).toBe(1);
  });

  it('shows only the maximised tile, as one tile on a 1x1 grid', () => {
    const view = deriveGridView(state({ maximisedId: 'f' }));
    expect(view).toMatchObject({ tileIds: ['f'], cols: 1, rows: 1, maximisedId: 'f' });
  });

  it('forgets a maximised tile that was hidden', () => {
    const view = deriveGridView(state({ maximisedId: 'f', hidden: new Set(['f']) }));
    expect(view.maximisedId).toBeNull();
    expect(view.tileIds).not.toContain('f');
  });

  it('zooming out puts more tiles on a page and can remove the pager', () => {
    const wide = { areaWidth: 2544, areaHeight: 1320 };
    const members = Array.from({ length: 14 }, (_, i) => `s${i}`);
    expect(deriveGridView(state({ ...wide, memberIds: members, font: 14 })).pages).toBe(2);
    const zoomed = deriveGridView(state({ ...wide, memberIds: members, font: 10 }));
    expect(zoomed.pages).toBe(1);
    expect(zoomed.tileIds).toHaveLength(14);
  });
});

describe('chip rules', () => {
  it('ignores a chip whose session is in main, until it returns', () => {
    const s = state({ inMain: new Set(['b']) });
    expect(toggleChip(s, 'b')).toBe(s.hidden);
    expect(soloChip(s, 'b')).toBe(s.hidden);
  });

  it('ignores ids that are not members', () => {
    const s = state();
    expect(toggleChip(s, 'nope')).toBe(s.hidden);
  });

  it('shift+click shows only that chip', () => {
    expect([...soloChip(state(), 'c')].sort()).toEqual(['a', 'b', 'd', 'e', 'f', 'g', 'h']);
  });

  it('All and None set every chip', () => {
    expect(showAll().size).toBe(0);
    expect(hideAll(state()).size).toBe(8);
  });

  it('Ctrl+1..9 index the chip bar order, not the page', () => {
    const s = state({ page: 1 });
    expect([...toggleChipByIndex(s, 0)]).toEqual(['a']);
    expect(toggleChipByIndex(s, 20)).toBe(s.hidden);
  });
});

describe('navigation helpers', () => {
  it('finds the page a tile is on, so a letter or chip jump can flip to it', () => {
    expect(pageOfTile(state(), 'f')).toBe(1);
    expect(pageOfTile(state(), 'a')).toBe(0);
    expect(pageOfTile(state({ hidden: new Set(['f']) }), 'f')).toBeNull();
  });

  it('pages without wrapping', () => {
    expect(pageBy(state(), -1)).toBe(0);
    expect(pageBy(state(), 1)).toBe(1);
    expect(pageBy(state({ page: 1 }), 1)).toBe(1);
  });

  it('zoom steps one px and stays inside 8..24', () => {
    expect(zoomBy(state(), 1)).toBe(15);
    expect(zoomBy(state({ font: 8 }), -1)).toBe(8);
    expect(zoomBy(state({ font: 24 }), 1)).toBe(24);
  });
});
