import { describe, expect, it } from 'vitest';
import {
  deriveGridView, soloChip, toggleChip,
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
  it('pulls the next tile up when one is hidden, and keeps order when it comes back', () => {
    const hidden = toggleChip(state(), 'c');
    expect(deriveGridView(state({ hidden })).tileIds).toEqual(['a', 'b', 'd', 'e']);
    expect(deriveGridView(state({ hidden: toggleChip(state({ hidden }), 'c') })).tileIds).toEqual(['a', 'b', 'c', 'd']);
  });

  it('clamps the current page when the page count shrinks', () => {
    const view = deriveGridView(state({ page: 1, hidden: new Set(['e', 'f', 'g', 'h']) }));
    expect(view.page).toBe(0);
  });

  it('keeps a placeholder tile in its slot', () => {
    const view = deriveGridView(state({ inMain: new Set(['b']) }));
    expect(view.tileIds).toContain('b');
    expect(view.inMainCount).toBe(1);
  });

  it('forgets a maximised tile that was hidden', () => {
    const view = deriveGridView(state({ maximisedId: 'f', hidden: new Set(['f']) }));
    expect(view.maximisedId).toBeNull();
    expect(view.tileIds).not.toContain('f');
  });
});

describe('chip rules', () => {
  it('ignores a chip whose session is in main, until it returns', () => {
    const s = state({ inMain: new Set(['b']) });
    expect(toggleChip(s, 'b')).toBe(s.hidden);
    expect(soloChip(s, 'b')).toBe(s.hidden);
  });
});

