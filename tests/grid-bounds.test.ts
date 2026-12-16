import { describe, expect, it } from 'vitest';
import { monitorKey, pickGridDisplay, resolveGridBounds } from '../src/electron/grid-bounds';

const work = { x: 0, y: 0, width: 1920, height: 1040 };

describe('grid window bounds per monitor', () => {
  it('keys a monitor by resolution and DPI scale', () => {
    expect(monitorKey({ size: { width: 2560, height: 1440 }, scaleFactor: 1 })).toBe('2560x1440@100');
    expect(monitorKey({ size: { width: 3840, height: 2160 }, scaleFactor: 1.5 })).toBe('3840x2160@150');
  });

  it('restores saved bounds that are still on the monitor', () => {
    const saved = { x: 100, y: 80, width: 1200, height: 800 };
    expect(resolveGridBounds(saved, work)).toEqual(saved);
  });

  it('opens centred and large when nothing was saved', () => {
    const bounds = resolveGridBounds(undefined, work);
    expect(bounds.width).toBe(Math.round(1920 * 0.85));
    expect(bounds.x + bounds.width / 2).toBeCloseTo(960, 0);
  });

  it('does not trust bounds that would park the window off-screen', () => {
    const bounds = resolveGridBounds({ x: 5000, y: 5000, width: 1200, height: 800 }, work);
    expect(bounds.x).toBeLessThan(1920);
    expect(bounds.y).toBeLessThan(1040);
  });

  it('never opens smaller than a window that can hold a tile', () => {
    expect(resolveGridBounds({ x: 0, y: 0, width: 100, height: 50 }, work)).toMatchObject({ width: 640, height: 440 });
  });
});

describe('which monitor a new grid opens on', () => {
  it('prefers a monitor other than the main window\'s', () => {
    expect(pickGridDisplay([{ id: 1 }, { id: 2 }], 1)).toEqual({ id: 2 });
  });

  it('falls back to the main window\'s monitor when there is only one', () => {
    expect(pickGridDisplay([{ id: 1 }], 1)).toEqual({ id: 1 });
  });
});
