import { describe, expect, it } from 'vitest';
import { contextPercent, usageChart, USAGE_CHART_SPAN_MS } from '../../src/session/usage-chart.js';

const now = 1_000_000_000_000;
const limits = { amber: 150_000, red: 180_000 }; // auto limits of a 200k window

describe('usageChart', () => {
  it('scales context to the ring: red lands at 90, the window at 100', () => {
    expect(contextPercent(180_000, limits)).toBeCloseTo(90);
    expect(contextPercent(200_000, limits)).toBeCloseTo(100);
    expect(contextPercent(1, undefined)).toBeUndefined();
  });

  it('overlays context and both quota windows as % used on one span', () => {
    const c = usageChart(
      [{ at: now - USAGE_CHART_SPAN_MS / 2, tokens: 100_000 }, { at: now, tokens: 150_000 }],
      limits,
      { fiveHour: { usedPercent: 40 }, weekly: { usedPercent: 10 }, measuredAtEpochMs: now, history: [{ at: now - USAGE_CHART_SPAN_MS, fiveHour: 0, weekly: 5 }] } as never,
      now,
    )!;
    expect(c.ceiling).toBe(100);
    expect(c.amberPct).toBeCloseTo(75);
    expect(c.redPct).toBeCloseTo(90);
    expect(c.context).toEqual([{ x: 0.5, pct: 50 }, { x: 1, pct: 75 }]);
    expect(c.fiveHour).toEqual([{ x: 0, pct: 0 }, { x: 1, pct: 40 }]);
    expect(c.weekly.at(-1)).toEqual({ x: 1, pct: 10 });
  });

  it('lifts the ceiling when context goes past 100', () => {
    const c = usageChart([{ at: now, tokens: 240_000 }], limits, null, now)!;
    expect(c.context[0].pct).toBeCloseTo(120);
    expect(c.ceiling).toBeGreaterThan(120);
  });

  it('drops readings older than the span and returns null with nothing to draw', () => {
    expect(usageChart([{ at: now - USAGE_CHART_SPAN_MS - 1, tokens: 5 }], limits, null, now)).toBeNull();
    expect(usageChart([{ at: now, tokens: 5 }], undefined, null, now)).toBeNull();
  });
});
