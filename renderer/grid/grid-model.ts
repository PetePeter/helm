/**
 * Grid window view model: from "which sessions, which are hidden, which page,
 * what zoom" to "which tiles are on screen".
 *
 * Plain functions over a plain state object so the rules are testable without
 * Vue, Pinia or a DOM; `stores/grid.ts` is the thin reactive wrapper.
 */

import {
  clampFont,
  computeLayout,
  fitToCount,
  paginate,
  type CellSize,
  type GridLayout,
} from './grid-layout.js';

export interface GridViewState {
  /** Members in tile order, fixed when the grid opened. */
  memberIds: readonly string[];
  /** Members currently shown in the main window (their tile is a placeholder). */
  inMain: ReadonlySet<string>;
  /** Members the user hid with a chip. They stay in this grid. */
  hidden: ReadonlySet<string>;
  page: number;
  maximisedId: string | null;
  font: number;
  areaWidth: number;
  areaHeight: number;
  cell?: CellSize;
}

export interface GridView {
  layout: GridLayout;
  /** Shown tiles in order across all pages: members minus hidden. */
  visibleIds: string[];
  pages: number;
  page: number;
  /** Tiles on the current page, or the one maximised tile. */
  tileIds: string[];
  /** Grid shape the current page's tiles are laid out in. */
  cols: number;
  rows: number;
  /** The maximised tile, when one is set and still shown. */
  maximisedId: string | null;
  hiddenCount: number;
  inMainCount: number;
}

export function deriveGridView(state: GridViewState): GridView {
  const layout = computeLayout({
    areaWidth: state.areaWidth,
    areaHeight: state.areaHeight,
    font: state.font,
    cell: state.cell,
  });
  const visibleIds = state.memberIds.filter(id => !state.hidden.has(id));
  const maximisedId = state.maximisedId !== null && visibleIds.includes(state.maximisedId)
    ? state.maximisedId
    : null;
  const paged = paginate(visibleIds, layout.perPage, state.page);

  if (maximisedId !== null) {
    return {
      layout, visibleIds, pages: paged.pages, page: paged.page, tileIds: [maximisedId], cols: 1, rows: 1,
      maximisedId, hiddenCount: state.hidden.size, inMainCount: state.inMain.size,
    };
  }
  const shape = fitToCount(paged.ids.length, layout.cols, layout.rows);
  return {
    layout, visibleIds, pages: paged.pages, page: paged.page, tileIds: paged.ids, cols: shape.cols, rows: shape.rows,
    maximisedId: null, hiddenCount: state.hidden.size, inMainCount: state.inMain.size,
  };
}

/** Click on a chip: toggles its tile. A placeholder's chip waits until the session is back. */
export function toggleChip(state: GridViewState, id: string): ReadonlySet<string> {
  if (!state.memberIds.includes(id) || state.inMain.has(id)) return state.hidden;
  const next = new Set(state.hidden);
  if (!next.delete(id)) next.add(id);
  return next;
}

/** Shift+click on a chip: show only that one. */
export function soloChip(state: GridViewState, id: string): ReadonlySet<string> {
  if (!state.memberIds.includes(id) || state.inMain.has(id)) return state.hidden;
  return new Set(state.memberIds.filter(other => other !== id));
}

export function showAll(): ReadonlySet<string> {
  return new Set();
}

export function hideAll(state: GridViewState): ReadonlySet<string> {
  return new Set(state.memberIds);
}

/** Ctrl+1..9 and HUD digits: toggle the n-th chip in bar order (not page order). */
export function toggleChipByIndex(state: GridViewState, index: number): ReadonlySet<string> {
  const id = state.memberIds[index];
  return id === undefined ? state.hidden : toggleChip(state, id);
}

/** The page a shown tile is on, so focusing it by letter or chip can jump there. */
export function pageOfTile(state: GridViewState, id: string): number | null {
  const view = deriveGridView({ ...state, maximisedId: null });
  const index = view.visibleIds.indexOf(id);
  return index < 0 ? null : Math.floor(index / view.layout.perPage);
}

/** Step the page without wrapping. */
export function pageBy(state: GridViewState, delta: number): number {
  const view = deriveGridView(state);
  return Math.max(0, Math.min(view.pages - 1, view.page + delta));
}

export function zoomBy(state: GridViewState, delta: number): number {
  return clampFont(state.font + delta);
}
