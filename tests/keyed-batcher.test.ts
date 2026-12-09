import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createKeyedBatcher } from '../renderer/utils/keyed-batcher.js';

describe('createKeyedBatcher', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('applies a burst once per window, merging updates per key', () => {
    const applied: Array<Array<[string, Record<string, number>]>> = [];
    const batch = createKeyedBatcher<Record<string, number>>(
      entries => applied.push([...entries]),
      (a, b) => ({ ...a, ...b }),
      50,
    );

    batch.push('s1', { a: 1 });
    batch.push('s2', { a: 9 });
    batch.push('s1', { b: 2 });
    batch.push('s1', { a: 3 });
    expect(applied).toHaveLength(0);

    vi.advanceTimersByTime(50);
    expect(applied).toEqual([[['s1', { a: 3, b: 2 }], ['s2', { a: 9 }]]]);
  });

  it('starts a fresh window after applying', () => {
    const apply = vi.fn();
    const batch = createKeyedBatcher<number>(apply, (_a, b) => b, 50);
    batch.push('s1', 1);
    vi.advanceTimersByTime(50);
    batch.push('s1', 2);
    vi.advanceTimersByTime(50);
    expect(apply).toHaveBeenCalledTimes(2);
    expect([...apply.mock.calls[1][0]]).toEqual([['s1', 2]]);
  });
});
