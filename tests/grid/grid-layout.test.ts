import { describe, expect, it } from 'vitest';
import {
  clampFont, computeLayout, estimateCell, fitToCount, paginate, DEFAULT_GRID_FONT,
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

  it('matches the approved mock for the DPI-scaled monitors in its table', () => {
    const perPage = (w: number, h: number, scale: number, font: number) =>
      computeLayout({ ...windowArea(w, h, scale), font }).perPage;
    expect(perPage(3840, 2160, 150, 14)).toBe(9);
    expect(perPage(1920, 1080, 125, 14)).toBe(2);
    expect(perPage(3840, 2160, 200, 14)).toBe(4);
  });

  it('fits more tiles as the font shrinks and fewer as it grows', () => {
    const area = windowArea(2560, 1440);
    const at = (font: number) => computeLayout({ ...area, font }).perPage;
    expect(at(10)).toBe(20);
    expect(at(10)).toBeGreaterThan(at(14));
    expect(at(18)).toBeLessThan(at(14));
  });

  it('never goes below one tile and flags a window too small for a minimum tile', () => {
    const tiny = computeLayout({ areaWidth: 300, areaHeight: 200, font: 14 });
    expect(tiny).toMatchObject({ cols: 1, rows: 1, perPage: 1, belowMinimum: true });
    expect(computeLayout({ ...windowArea(1920, 1080), font: 14 }).belowMinimum).toBe(false);
  });

  it('keeps every tile at least 80x20 cells', () => {
    const layout = computeLayout({ ...windowArea(2560, 1440), font: 14 });
    const tileWidth = (windowArea(2560, 1440).areaWidth - (layout.cols - 1) * 8) / layout.cols;
    expect(tileWidth).toBeGreaterThanOrEqual(layout.tileMinWidth);
    expect(layout.tileMinWidth).toBe(80 * estimateCell(14).width + 10);
  });

  it('prefers a measured cell over the estimate', () => {
    const area = windowArea(1920, 1080);
    const wide = computeLayout({ ...area, font: 14, cell: { width: 12, height: 18 } });
    expect(wide.cols).toBeLessThan(computeLayout({ ...area, font: 14 }).cols);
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

describe('fitToCount', () => {
  it('keeps the full page shape when the page is full', () => {
    expect(fitToCount(9, 3, 3)).toEqual({ cols: 3, rows: 3 });
  });

  it('shrinks a partial page so the tiles grow to fill the area', () => {
    expect(fitToCount(6, 3, 3)).toEqual({ cols: 3, rows: 2 });
    expect(fitToCount(4, 3, 3)).toEqual({ cols: 2, rows: 2 });
    expect(fitToCount(1, 3, 3)).toEqual({ cols: 1, rows: 1 });
  });
});

describe('paginate', () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

  it('cuts one stable list into pages', () => {
    expect(paginate(ids, 4, 0)).toEqual({ pages: 2, page: 0, ids: ['a', 'b', 'c', 'd'] });
    expect(paginate(ids, 4, 1).ids).toEqual(['e', 'f', 'g', 'h']);
  });

  it('clamps an out-of-range page, as after tiles are hidden or closed', () => {
    expect(paginate(['a'], 4, 5)).toEqual({ pages: 1, page: 0, ids: ['a'] });
    expect(paginate(ids, 4, -2).page).toBe(0);
  });

  it('is one empty page for no tiles', () => {
    expect(paginate([], 4, 0)).toEqual({ pages: 1, page: 0, ids: [] });
  });
});
