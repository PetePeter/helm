/**
 * Grid layout maths: how many tiles fit a window, and which slice is on a page.
 *
 * Pure and DOM-free. The window measures its tile area and the terminal font and
 * hands both here; nothing in this file knows about xterm, Vue or Electron. The
 * numbers (80x20 cells minimum, 8px gaps, 10px/38px tile padding) are the
 * approved mock-up's (the horizontal chrome adds the scrollbar the mock left out,
 * so a minimum tile really holds 80 columns), so a 1080p window gives 2x2 and a
 * 1440p window gives 3x3 at the default 14px font.
 */

import { clampGridFont, DEFAULT_GRID_FONT, MAX_GRID_FONT, MIN_GRID_FONT } from '../../src/types/grid.js';

export { DEFAULT_GRID_FONT, MAX_GRID_FONT, MIN_GRID_FONT };

/** Gap between tiles and padding around the tile area, css px. */
export const GRID_GAP = 8;
/** Smallest terminal a tile may hold. TUIs break below this, so tiles never shrink past it. */
export const MIN_TILE_COLS = 80;
export const MIN_TILE_ROWS = 20;
/**
 * Tile chrome around the terminal cells. Horizontally: 4px padding and 1px border
 * each side, plus the 14px scrollbar FitAddon reserves whenever there is
 * scrollback. Vertically: the 28px header, 4px padding and 1px border top and bottom.
 */
const XTERM_SCROLLBAR = 14;
const TILE_CHROME_X = 10 + XTERM_SCROLLBAR;
const TILE_CHROME_Y = 38;

export interface CellSize { width: number; height: number }

/**
 * Estimated xterm cell for a font size, css px. Cascadia Code at 14px is 8x18.
 * The window can pass a measured cell instead (`GridLayoutInput.cell`) when it
 * has one; the estimate keeps the layout deterministic without a DOM.
 */
export function estimateCell(font: number): CellSize {
  return { width: Math.round(font * 0.586), height: Math.round(font * 1.3) };
}

export const clampFont = clampGridFont;

export interface GridLayoutInput {
  /** Size of the tile area's content box (inside its padding), css px. */
  areaWidth: number;
  areaHeight: number;
  font: number;
  cell?: CellSize;
}

export interface GridLayout {
  font: number;
  cell: CellSize;
  tileMinWidth: number;
  tileMinHeight: number;
  cols: number;
  rows: number;
  perPage: number;
  /** True when the area cannot hold even one minimum tile; the area then scrolls. */
  belowMinimum: boolean;
}

export function computeLayout(input: GridLayoutInput): GridLayout {
  const font = clampFont(input.font);
  const cell = input.cell ?? estimateCell(font);
  const tileMinWidth = MIN_TILE_COLS * cell.width + TILE_CHROME_X;
  const tileMinHeight = MIN_TILE_ROWS * cell.height + TILE_CHROME_Y;
  const cols = Math.max(1, Math.floor((input.areaWidth + GRID_GAP) / (tileMinWidth + GRID_GAP)));
  const rows = Math.max(1, Math.floor((input.areaHeight + GRID_GAP) / (tileMinHeight + GRID_GAP)));
  return {
    font,
    cell,
    tileMinWidth,
    tileMinHeight,
    cols,
    rows,
    perPage: cols * rows,
    belowMinimum: input.areaWidth < tileMinWidth || input.areaHeight < tileMinHeight,
  };
}

/**
 * Shrink the grid to the tiles actually on the page, so 3 tiles in a 3x3 page
 * grow to fill it rather than sit in the corner.
 */
export function fitToCount(count: number, cols: number, rows: number): { cols: number; rows: number } {
  if (count >= cols * rows) return { cols, rows };
  const r = Math.min(rows, Math.max(1, Math.ceil(count / cols)));
  const c = Math.min(cols, Math.max(1, Math.ceil(count / r)));
  return { cols: c, rows: r };
}

export interface PageSlice {
  pages: number;
  /** The requested page clamped into range. */
  page: number;
  ids: string[];
}

/** One stable list cut into pages: a tile never changes place because of activity. */
export function paginate(ids: readonly string[], perPage: number, page: number): PageSlice {
  const size = Math.max(1, perPage);
  const pages = Math.max(1, Math.ceil(ids.length / size));
  const clamped = Math.max(0, Math.min(Math.trunc(page) || 0, pages - 1));
  return { pages, page: clamped, ids: ids.slice(clamped * size, (clamped + 1) * size) };
}
