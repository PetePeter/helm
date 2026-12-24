import { describe, expect, it } from 'vitest';
import { contextLevel, resolveContextLimits } from '../../src/session/context-limits.js';

describe('resolveContextLimits', () => {
  it('ignores manual limits whose red is not above amber, falling back to auto', () => {
    expect(resolveContextLimits({ contextLimits: { amber: 120_000, red: 120_000 } }, 100))
      .toEqual({ amber: 75, red: 90 });
    expect(resolveContextLimits({ contextLimits: { amber: 0, red: 5 } }, 100))
      .toEqual({ amber: 75, red: 90 });
  });
});

describe('contextLevel', () => {
  const limits = { amber: 75, red: 90 };
  it('turns amber above the amber limit and red above the red limit', () => {
    expect(contextLevel(75, limits)).toBe('ok');
    expect(contextLevel(76, limits)).toBe('warn');
    expect(contextLevel(90, limits)).toBe('warn');
    expect(contextLevel(91, limits)).toBe('hot');
  });
});
