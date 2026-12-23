/**
 * Pure drag geometry: thresholds, the five zones, outer edges, tab reorder
 * indices, and preview rectangles. No DOM, no Vue — the same rules the renderer
 * and the model agree on.
 */
import { describe, expect, it } from 'vitest';
import {
  isNoOpReorder,
  previewRectForEdge,
  resolveDrop,
  zoneForPoint,
  type DockDragSurface,
} from '../renderer/dock-drag';
import {
  PANE_ARTIFACTS,
  PANE_DRAFT,
  PANE_TERMINAL,
} from '../renderer/dock-types';

const PANE: { x: number; y: number; width: number; height: number } = { x: 100, y: 100, width: 400, height: 200 };

describe('zoneForPoint', () => {
  it('resolves all five zones and rejects points outside the pane', () => {
    expect(zoneForPoint(PANE, { x: 300, y: 200 })).toBe('center');
    expect(zoneForPoint(PANE, { x: 110, y: 200 })).toBe('left');
    expect(zoneForPoint(PANE, { x: 490, y: 200 })).toBe('right');
    expect(zoneForPoint(PANE, { x: 300, y: 110 })).toBe('top');
    expect(zoneForPoint(PANE, { x: 300, y: 290 })).toBe('bottom');
    expect(zoneForPoint(PANE, { x: 90, y: 200 })).toBeNull();
    expect(zoneForPoint(PANE, { x: 300, y: 400 })).toBeNull();
  });
});

describe('preview geometry', () => {
  it('draws the outer-edge strip at the track the grid will actually give it', () => {
    // 400px wide: (400 - 4px splitter) * 0.25 = 99, clear of the 96px floor.
    expect(previewRectForEdge(PANE, 'left')).toEqual({ x: 100, y: 100, width: 99, height: 200 });
    expect(previewRectForEdge(PANE, 'right')).toEqual({ x: 401, y: 100, width: 99, height: 200 });
    // 200px tall: (200 - 4) * 0.25 = 49, so the 96px floor wins instead.
    expect(previewRectForEdge(PANE, 'top')).toEqual({ x: 100, y: 100, width: 400, height: 96 });
    expect(previewRectForEdge(PANE, 'bottom')).toEqual({ x: 100, y: 204, width: 400, height: 96 });
  });
});

describe('tab reorder', () => {
  const tabs = [
    { paneId: PANE_TERMINAL, rect: { x: 0, y: 0, width: 100, height: 30 } },
    { paneId: PANE_DRAFT, rect: { x: 100, y: 0, width: 100, height: 30 } },
  ];

  it('recognises an insertion that would rebuild the strip unchanged', () => {
    // Terminal already sits at 0 and Draft at 1, so those slots are no-ops.
    expect(isNoOpReorder(tabs, PANE_TERMINAL, 0)).toBe(true);
    expect(isNoOpReorder(tabs, PANE_TERMINAL, 1)).toBe(false);
    expect(isNoOpReorder(tabs, PANE_DRAFT, 1)).toBe(true);
    expect(isNoOpReorder(tabs, PANE_DRAFT, 0)).toBe(false);
    // An out-of-range index still resolves to the last slot.
    expect(isNoOpReorder(tabs, PANE_DRAFT, 9)).toBe(true);
    expect(isNoOpReorder(tabs, PANE_ARTIFACTS, 0)).toBe(false);
  });
});

describe('resolveDrop', () => {
  const workspace = { x: 0, y: 0, width: 1000, height: 600 };
  const surfaces: DockDragSurface[] = [
    {
      paneId: PANE_TERMINAL,
      rect: { x: 0, y: 0, width: 600, height: 600 },
      tabStrip: {
        rect: { x: 0, y: 0, width: 600, height: 30 },
        tabs: [
          { paneId: PANE_TERMINAL, rect: { x: 0, y: 0, width: 100, height: 30 } },
          { paneId: PANE_DRAFT, rect: { x: 100, y: 0, width: 100, height: 30 } },
        ],
      },
    },
    {
      paneId: PANE_ARTIFACTS,
      rect: { x: 600, y: 0, width: 400, height: 600 },
      tabStrip: {
        rect: { x: 600, y: 0, width: 400, height: 30 },
        tabs: [{ paneId: PANE_ARTIFACTS, rect: { x: 600, y: 0, width: 100, height: 30 } }],
      },
    },
  ];

  it('resolves nothing when a tab is dropped back into its own slot', () => {
    // No preview and no drop, so the layout is never rewritten for a non-move.
    expect(resolveDrop(PANE_TERMINAL, { x: 10, y: 5 }, surfaces, workspace)).toBeNull();
    expect(resolveDrop(PANE_DRAFT, { x: 180, y: 5 }, surfaces, workspace)).toBeNull();
  });

  it('ignores a hidden group whose strip measures zero', () => {
    const collapsed: DockDragSurface[] = [{
      paneId: PANE_DRAFT,
      rect: { x: 0, y: 0, width: 0, height: 0 },
      tabStrip: {
        rect: { x: 0, y: 0, width: 0, height: 0 },
        tabs: [{ paneId: PANE_DRAFT, rect: { x: 0, y: 0, width: 0, height: 0 } }],
      },
    }];
    // Without the guard the collapsed strip would claim the workspace corner as
    // a centre drop onto a pane the user cannot even see.
    expect(resolveDrop(PANE_ARTIFACTS, { x: 0, y: 0 }, collapsed, workspace))
      .toMatchObject({ kind: 'edge', side: 'left' });
  });
});
