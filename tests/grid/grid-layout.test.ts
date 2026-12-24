import { describe, expect, it } from 'vitest';
import {
  clampFont, computeLayout, paginate, DEFAULT_GRID_FONT,
} from '../../renderer/grid/grid-layout';

/** The mock's window frame: 32px title + 40px chips + 32px footer, 8px padding. */
function windowArea(w: number, h: number, scale = 100) {
  const cssW = Math.round(w * 100 / scale);
  const cssH = Math.round(h * 100 / scale);
  return { areaWidth: cssW - 16, areaHeight: cssH - 104 - 16 };
}

describe('tiles per page', () => {
  it('gives 2x2 on 1080p and 3x3 on 1440p at the default 14px font', () => {
    expect(computeLayout({ ...windowArea(1920, 1080), font: DEFAULT_GRID_FONT })).toMatchObject({ cols: 2, rows: 2, perPage: 4 });
    expect(computeLayout({ ...windowArea(2560, 1440), font: DEFAULT_GRID_FONT })).toMatchObject({ cols: 3, rows: 3, perPage: 9 });
  });

  it('never goes below one tile and flags a window too small for a minimum tile', () => {
    const tiny = computeLayout({ areaWidth: 300, areaHeight: 200, font: 14 });
    expect(tiny).toMatchObject({ cols: 1, rows: 1, perPage: 1, belowMinimum: true });
    expect(computeLayout({ ...windowArea(1920, 1080), font: 14 }).belowMinimum).toBe(false);
  });

  /**
   * The terminal inside a tile is sized the way FitAddon sizes it: the body minus
   * its padding and border, minus the 14px scrollbar xterm reserves, divided by the
   * cell. Every tile the layout can produce must still hold 80x20.
   */
  function fittedCells(tileW: number, tileH: number, cell: { width: number; height: number }) {
    const SCROLLBAR = 14;
    const BODY_PADDING_AND_BORDER = 2 * 4 + 2 * 1;
    const HEADER = 28;
    return {
      cols: Math.floor((tileW - BODY_PADDING_AND_BORDER - SCROLLBAR) / cell.width),
      rows: Math.floor((tileH - HEADER - BODY_PADDING_AND_BORDER) / cell.height),
    };
  }

  it.each([
    [1920, 1080, 14], [2560, 1440, 14], [3840, 2160, 14], [2560, 1440, 10], [3840, 2160, 18], [1920, 1080, 12],
  ])('every tile in a %ix%i window at %ipx holds at least 80x20 terminal cells', (w, h, font) => {
    const area = windowArea(w, h);
    const layout = computeLayout({ ...area, font });
    const tileW = (area.areaWidth - (layout.cols - 1) * 8) / layout.cols;
    const tileH = (area.areaHeight - (layout.rows - 1) * 8) / layout.rows;
    const { cols, rows } = fittedCells(tileW, tileH, layout.cell);
    expect(cols).toBeGreaterThanOrEqual(80);
    expect(rows).toBeGreaterThanOrEqual(20);
  });
});

describe('font bounds', () => {
  it('clamps zoom to 8..24px and recovers from garbage', () => {
    expect(clampFont(3)).toBe(8);
    expect(clampFont(99)).toBe(24);
    expect(clampFont(13.6)).toBe(14);
    expect(clampFont(Number.NaN)).toBe(DEFAULT_GRID_FONT);
  });
});

describe('paginate', () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

  it('clamps an out-of-range page, as after tiles are hidden or closed', () => {
    expect(paginate(['a'], 4, 5)).toEqual({ pages: 1, page: 0, ids: ['a'] });
    expect(paginate(ids, 4, -2).page).toBe(0);
  });
});
