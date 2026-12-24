import { describe, expect, it } from 'vitest';
import { usageChart } from '../../src/session/usage-chart.js';

const now = 1_000_000_000_000;
const limits = { amber: 150_000, red: 180_000 }; // auto limits of a 200k window

describe('usageChart', () => {
  it('plots no point for a quota window that has reset since the reading, only its earlier history', () => {
    const quota = {
      fiveHour: { usedPercent: 80, resetsAtEpochMs: now - 1 }, // ended after the reading: the 80 is no longer true
      weekly: { usedPercent: 10, resetsAtEpochMs: now + 1_000_000 },
      measuredAtEpochMs: now - 60_000,
      history: [{ at: now - 3_600_000, fiveHour: 60, weekly: 9 }],
    };
    const c = usageChart([], undefined, quota as never, now)!;
    expect(c.fiveHour).toEqual([{ x: expect.any(Number), pct: 60 }]);
    expect(c.weekly.map(p => p.pct)).toEqual([9, 10]);
  });

  it('lifts the ceiling when context goes past 100', () => {
    const c = usageChart([{ at: now, tokens: 240_000 }], limits, null, now)!;
    expect(c.context[0].pct).toBeCloseTo(120);
    expect(c.ceiling).toBeGreaterThan(120);
  });
});
