/**
 * Plan canvas viewport: the view keeps a fixed zoom (screen px per canvas
 * unit). Resizing the pane shows more or less canvas — it never rescales the
 * plan. Real helpers, no DOM.
 */
import { describe, it, expect } from 'vitest';
import { resizeViewBox, viewBoxFromSaved, savedFromViewBox } from '../renderer/plans/plan-viewport.js';

const zoomOf = (vb: { w: number }, pxW: number) => pxW / vb.w;

describe('plan viewport', () => {

  it('ignores a pane with no size yet (hidden) instead of collapsing the view', () => {
    const vb = { x: 0, y: 0, w: 400, h: 300 };
    expect(resizeViewBox(vb, { w: 0, h: 0 }, { w: 800, h: 600 })).toEqual(vb);
    expect(resizeViewBox(vb, { w: 800, h: 600 }, { w: 0, h: 0 })).toEqual(vb);
  });

  it('a saved view restores the same zoom and position in a differently sized pane', () => {
    const saved = savedFromViewBox({ x: 120, y: 40, w: 400, h: 300 }, { w: 800, h: 600 });
    const restored = viewBoxFromSaved(saved, { w: 1000, h: 500 });
    expect(zoomOf(restored, 1000)).toBe(2);
    expect(restored).toMatchObject({ x: 120, y: 40, w: 500, h: 250 });
  });
});
