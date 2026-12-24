import { describe, it, expect } from 'vitest';
import {
  quotaBurn,
  type QuotaHistoryPoint,
} from '../../src/session/quota-burn.js';
import { formatQuotaBurn } from '../../renderer/session-context-usage.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = 1_800_000_000_000;

function snap(at: number, fiveHour: number, weekly = 10, fiveReset = at + 4 * HOUR, weeklyReset = at + 72 * HOUR) {
  return {
    fiveHour: { usedPercent: fiveHour, resetsAtEpochMs: fiveReset },
    weekly: { usedPercent: weekly, resetsAtEpochMs: weeklyReset },
    measuredAtEpochMs: at,
  };
}

describe('quotaBurn', () => {
  it('projects when the quota runs out at the current rate', () => {
    const history: QuotaHistoryPoint[] = [{ at: NOW - HOUR, fiveHour: 60, weekly: 10 }];
    const burn = quotaBurn(history, snap(NOW, 70, 10, NOW + 5 * HOUR), 'fiveHour', NOW);
    expect(burn?.outInMs).toBe(3 * HOUR);
    expect(burn?.beforeReset).toBe(true);
    expect(burn?.marginMs).toBe(2 * HOUR);
    expect(formatQuotaBurn(burn)).toBe('runs out 2h 0m before reset');
  });

  it('does not flag a burn that lasts until the reset', () => {
    const history: QuotaHistoryPoint[] = [{ at: NOW - HOUR, fiveHour: 60, weekly: 10 }];
    const burn = quotaBurn(history, snap(NOW, 70, 10, NOW + 1 * HOUR), 'fiveHour', NOW);
    expect(burn?.beforeReset).toBe(false);
    expect(burn?.marginMs).toBe(-2 * HOUR);
    expect(formatQuotaBurn(burn)).toBe('lasts 2h 0m past reset');
  });

  it('ignores samples from before a window reset', () => {
    const history: QuotaHistoryPoint[] = [
      { at: NOW - HOUR, fiveHour: 90, weekly: 10 },
      { at: NOW - 30 * MIN, fiveHour: 5, weekly: 10 },
    ];
    const burn = quotaBurn(history, snap(NOW, 15), 'fiveHour', NOW);
    expect(burn?.perHour).toBeCloseTo(20);
  });

  it('gives no rate from under ten minutes of samples', () => {
    const history: QuotaHistoryPoint[] = [{ at: NOW - 5 * MIN, fiveHour: 20, weekly: 10 }];
    expect(quotaBurn(history, snap(NOW, 30), 'fiveHour', NOW)).toBeNull();
    expect(quotaBurn([], snap(NOW, 30), 'fiveHour', NOW)).toBeNull();
  });

  it('reads the weekly slope over the whole history, so slow weekly use still shows', () => {
    const history: QuotaHistoryPoint[] = [
      { at: NOW - 4 * HOUR, fiveHour: 0, weekly: 10 },
      { at: NOW - HOUR, fiveHour: 0, weekly: 12 },
    ];
    const burn = quotaBurn(history, snap(NOW, 0, 12), 'weekly', NOW);
    expect(burn?.perHour).toBeCloseTo(0.5);
    expect(formatQuotaBurn(burn)).toBe('lasts 4d 8h past reset');
  });
});

