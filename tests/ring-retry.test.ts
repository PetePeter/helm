import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RingRetry, RING_ANSWER_WINDOW_MS, RING_RETRY_AFTER_MS } from '../src/session/ring-retry.js';

describe('RingRetry', () => {
  let rings: Array<{ sessionId: string; reason: string }>;
  let missed: Array<{ sessionId: string; reason: string }>;
  let missedOnce: Array<{ sessionId: string; reason: string; retryAt: number }>;
  let retry: RingRetry;

  beforeEach(() => {
    vi.useFakeTimers();
    rings = [];
    missed = [];
    missedOnce = [];
    retry = new RingRetry({
      ring: (sessionId, reason) => { rings.push({ sessionId, reason }); return true; },
      missedOnce: (sessionId, reason, retryAt) => { missedOnce.push({ sessionId, reason, retryAt }); },
      missedTwice: (sessionId, reason) => { missed.push({ sessionId, reason }); },
    });
  });
  afterEach(() => { retry.dispose(); vi.useRealTimers(); });

  it('an unanswered or declined ring rings again once, 10 minutes after the answer window', () => {
    retry.rang('op', 'build done');
    vi.advanceTimersByTime(RING_ANSWER_WINDOW_MS + RING_RETRY_AFTER_MS - 1);
    expect(rings).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(rings).toEqual([{ sessionId: 'op', reason: 'build done' }]);
  });

  it('a second miss stops retrying and reports it once', () => {
    retry.rang('op', 'build done');
    vi.advanceTimersByTime(RING_ANSWER_WINDOW_MS + RING_RETRY_AFTER_MS);
    vi.advanceTimersByTime(RING_ANSWER_WINDOW_MS);
    expect(rings).toHaveLength(1);
    expect(missed).toEqual([{ sessionId: 'op', reason: 'build done' }]);
    vi.advanceTimersByTime(RING_ANSWER_WINDOW_MS + RING_RETRY_AFTER_MS);
    expect(rings).toHaveLength(1);
  });

  it('two sessions ringing keep independent retry chains', () => {
    retry.rang('op', 'first');
    retry.rang('work', 'second');
    vi.advanceTimersByTime(RING_ANSWER_WINDOW_MS + RING_RETRY_AFTER_MS);
    expect(rings).toEqual([{ sessionId: 'op', reason: 'first' }, { sessionId: 'work', reason: 'second' }]);
  });
});
