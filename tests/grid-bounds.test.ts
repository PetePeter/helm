import { describe, expect, it } from 'vitest';
import { resolveGridBounds } from '../src/electron/grid-bounds';

const work = { x: 0, y: 0, width: 1920, height: 1040 };

describe('grid window bounds per monitor', () => {
  it('does not trust bounds that would park the window off-screen', () => {
    const bounds = resolveGridBounds({ x: 5000, y: 5000, width: 1200, height: 800 }, work);
    expect(bounds.x).toBeLessThan(1920);
    expect(bounds.y).toBeLessThan(1040);
  });
});

