import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  startPushWatch, CHECK_INTERVAL_MS, MIN_REFETCH_GAP_MS, MAX_REFETCH_GAP_MS, SOURCE_LIMIT_MS, type PushWatch,
} from '../renderer/composables/usePushWatch.js';

const wait = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });
const minutes = (n: number) => n * 60_000;

describe('push watch', () => {
  let status = { late: false, period: 0 };
  let checkMs = 0;
  let refetchMs = 0;
  let refetches: number[] = [];
  let watch: PushWatch;

  const start = (overrides: Partial<Parameters<typeof startPushWatch>[0]> = {}) => {
    watch = startPushWatch({
      getStatus: async () => { await wait(checkMs); return status; },
      sources: { state: async () => { refetches.push(Date.now()); await wait(refetchMs); } },
      ...overrides,
    });
  };
  const goLate = () => { status = { late: true, period: status.period + 1 }; };
  const recover = () => { status = { ...status, late: false }; };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    status = { late: false, period: 0 }; checkMs = 0; refetchMs = 0; refetches = [];
  });
  afterEach(() => { watch.stop(); vi.restoreAllMocks(); vi.useRealTimers(); });

  it('fetches nothing while pushes arrive, also when an earlier page had a late period', async () => {
    status = { late: false, period: 4 };
    start();
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS * 20);
    expect(refetches).toEqual([]);
  });

  it('keeps fetching, spaced out, while pushes are late', async () => {
    goLate();
    start();
    await vi.advanceTimersByTimeAsync(minutes(10));
    expect(refetches.length).toBeGreaterThanOrEqual(5);
    const gaps = refetches.slice(1).map((at, i) => at - refetches[i]);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(MIN_REFETCH_GAP_MS);
  });

  it('backs off in proportion when the window is slow, up to a limit', async () => {
    goLate();
    checkMs = 5_000;
    refetchMs = 5_000;
    start();
    await vi.advanceTimersByTimeAsync(minutes(60));
    // 10 s of work each: at most about 5% of the time.
    expect(refetches.length).toBeGreaterThan(5);
    expect(refetches.length).toBeLessThanOrEqual(18);

    refetches = [];
    refetchMs = SOURCE_LIMIT_MS - 1;
    checkMs = SOURCE_LIMIT_MS - 1;
    await vi.advanceTimersByTimeAsync(minutes(180));
    const gaps = refetches.slice(1).map((at, i) => at - refetches[i]);
    expect(gaps.length).toBeGreaterThan(1);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(MAX_REFETCH_GAP_MS + 2 * (checkMs + refetchMs + CHECK_INTERVAL_MS));
  });

  it('fetches once more after recovery: pushes from the bad period may be lost', async () => {
    goLate();
    start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refetches).toHaveLength(1);
    recover();
    await vi.advanceTimersByTimeAsync(minutes(30));
    expect(refetches).toHaveLength(2);
  });

  it('does not wait out a long pause after recovery: pushes were skipped until then', async () => {
    goLate();
    refetchMs = SOURCE_LIMIT_MS - 1;
    start();
    await vi.advanceTimersByTimeAsync(SOURCE_LIMIT_MS);
    recover();
    await vi.advanceTimersByTimeAsync(MIN_REFETCH_GAP_MS + CHECK_INTERVAL_MS);
    expect(refetches).toHaveLength(2);
  });

  it('fetches once for a late period that began and ended between two checks', async () => {
    start();
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS + 1_000);
    goLate();
    recover();
    await vi.advanceTimersByTimeAsync(minutes(30));
    expect(refetches).toHaveLength(1);
  });

  it('distrusts pushes from the first fetch in a late period until pushes are in time', async () => {
    start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(watch.distrustsPushes()).toBe(false);
    goLate();
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
    expect(watch.distrustsPushes()).toBe(true);
    recover();
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
    expect(watch.distrustsPushes()).toBe(false);
  });

  it('trusts pushes again when the calls fail: they are then all there is', async () => {
    let broken = false;
    start({ getStatus: async () => { if (broken) throw new Error('no'); return status; } });
    goLate();
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS + 1);
    expect(watch.distrustsPushes()).toBe(true);
    broken = true;
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
    expect(watch.distrustsPushes()).toBe(false);
  });

  it('a source that fails or hangs neither blocks the others nor piles up', async () => {
    const hangs = vi.fn(() => new Promise<void>(() => {}));
    const fails = vi.fn(async () => { throw new Error('no'); });
    const works = vi.fn(async () => {});
    goLate();
    start({ sources: { hangs, fails, works } });
    // The first hang looks like an overload, so that one round is followed by a long pause.
    await vi.advanceTimersByTimeAsync(minutes(29));
    expect(works.mock.calls.length).toBeGreaterThan(5);
    expect(fails.mock.calls.length).toBe(works.mock.calls.length);
    expect(hangs).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(MAX_REFETCH_GAP_MS);
    expect(hangs).toHaveBeenCalledTimes(2);
  });

  it('fetches again after recovery until every source succeeded', async () => {
    const source = vi.fn().mockRejectedValueOnce(new Error('no')).mockResolvedValue(undefined);
    start({ sources: { source } });
    await vi.advanceTimersByTimeAsync(1_000);
    goLate();
    recover();
    await vi.advanceTimersByTimeAsync(minutes(30));
    expect(source).toHaveBeenCalledTimes(2);
  });

  it('keeps checking after a check that never answers', async () => {
    const getStatus = vi.fn().mockImplementationOnce(() => new Promise(() => {})).mockImplementation(async () => status);
    goLate();
    start({ getStatus });
    await vi.advanceTimersByTimeAsync(minutes(5));
    expect(refetches.length).toBeGreaterThan(0);
  });

  it('stops, also in the middle of a check or between two sources', async () => {
    goLate();
    checkMs = 1_000;
    start();
    await vi.advanceTimersByTimeAsync(500);
    watch.stop();
    await vi.advanceTimersByTimeAsync(minutes(10));
    expect(refetches).toEqual([]);

    checkMs = 0;
    const second = vi.fn(async () => {});
    start({ sources: { first: () => wait(1_000), second } });
    await vi.advanceTimersByTimeAsync(500);
    watch.stop();
    await vi.advanceTimersByTimeAsync(minutes(10));
    expect(second).not.toHaveBeenCalled();
    expect(watch.distrustsPushes()).toBe(false);
  });
});
