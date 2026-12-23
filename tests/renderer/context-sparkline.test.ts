/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest';
import { windowSamples } from '../../renderer/context-sparkline.js';

describe('windowSamples', () => {
  it('keeps the last window, carrying the earlier level in from the left and the latest out to now', () => {
    const samples = [{ at: 0, tokens: 10 }, { at: 50, tokens: 20 }, { at: 80, tokens: 30 }];
    expect(windowSamples(samples, 40, 100)).toEqual([
      { at: 40, tokens: 10 }, { at: 50, tokens: 20 }, { at: 80, tokens: 30 }, { at: 100, tokens: 30 },
    ]);
  });
});

