import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseScheduledTime, formatClock } from '../src/utils/time-parser.js';

describe('parseScheduledTime', () => {
  const NOW = new Date('2024-01-15T14:00:00.000Z').getTime(); // 14:00 UTC

  beforeEach(() => { vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });

  describe('absolute — am/pm', () => {
    // NOW is 14:00 UTC (2pm)

    it('rolls to tomorrow when time has passed', () => {
      // NOW is 14:00 UTC. The parser schedules for 9am local time.
      // In timezones where 9am has already passed (most of them), it rolls to tomorrow.
      // We verify: result is in the future, and the hours are 9.
      const result = parseScheduledTime('9am');
      expect(result).not.toBeNull();
      expect(result!.getTime()).toBeGreaterThan(NOW);
      expect(result!.getHours()).toBe(9);
    });

    it('handles 12am (midnight)', () => {
      const result = parseScheduledTime('12am');
      expect(result!.getHours()).toBe(0);
    });
  });

  describe('absolute — 24-hour / bare numbers', () => {

    it('returns null for out-of-range hours', () => {
      expect(parseScheduledTime('25:00')).toBeNull();
    });
  });
});

describe('formatClock — the session timer, stopwatch style', () => {
  it('drops leading zero units down to m:ss (E8: was 0:00:09:55)', () => {
    expect(formatClock(5_000)).toBe('0:05');
    expect(formatClock((9 * 60 + 55) * 1000)).toBe('9:55');
  });
});
