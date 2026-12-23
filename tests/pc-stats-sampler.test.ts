/** The real sampler with fake readers and a fake clock (docs/pc-stats.md). */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseFixedDisks } from '../src/session/fixed-disks.js';
import { PcStatsSampler, type PcStatsReaders } from '../src/session/pc-stats-sampler.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

describe('PcStatsSampler', () => {
  let sampler: PcStatsSampler;
  /** Percent of CPU time used between two readings; null = the counters stand still. */
  let cpuLoad: number | null;
  let ram: number;

  function start(readers: Partial<PcStatsReaders> = {}): void {
    const cpu = { idle: 0, total: 0 };
    sampler = new PcStatsSampler({
      now: () => Date.now(),
      cpuTimes: () => {
        if (cpuLoad !== null) {
          cpu.total += 1_000;
          cpu.idle += 1_000 - cpuLoad * 10;
        }
        return { ...cpu };
      },
      ramPercent: () => ram,
      listDisks: async () => [],
      ...readers,
    });
    sampler.start();
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100 * 5 * MINUTE);
    cpuLoad = 20;
    ram = 50;
  });

  afterEach(() => {
    sampler?.stop();
    vi.useRealTimers();
  });

  it('gives CPU only from two readings with time between them', async () => {
    start();
    expect(sampler.get().cpu).toBeNull();
    expect(sampler.get().ram?.percent).toBe(50);
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(sampler.get().cpu?.percent).toBe(20);
    cpuLoad = null;
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(sampler.get().cpu).toBeNull();
  });

  it('averages 5 minutes per slot, oldest first, and drops what is older than 24 slots', async () => {
    start();
    ram = 100;
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 5 * SECOND);
    expect(sampler.get().ram?.history).toEqual([...Array(23).fill(null), 99]);
    ram = 10;
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(sampler.get().ram?.history.slice(-3)).toEqual([null, 99, 10]);
    await vi.advanceTimersByTimeAsync(22 * 5 * MINUTE);
    expect(sampler.get().ram?.history).toEqual([99, ...Array(23).fill(10)]);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(sampler.get().ram?.history).toEqual(Array(24).fill(10));
  });

  it('leaves the slots of a sleep empty and measures CPU afresh after it', async () => {
    start();
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    vi.setSystemTime(Date.now() + 15 * MINUTE);
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(sampler.get().cpu).toBeNull();
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(sampler.get().cpu?.history.slice(-5)).toEqual([null, 20, null, null, 20]);
  });

  it('alerts over 90 on the unrounded value', async () => {
    ram = 90;
    start();
    expect(sampler.get().ram).toMatchObject({ percent: 90, alert: false });
    ram = 90.1;
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(sampler.get().ram).toMatchObject({ percent: 90, alert: true });
  });

  it('leaves out a failing and a hanging disk, and does not ask a hanging one again until it answers', async () => {
    let answer: (percent: number) => void = () => {};
    const asked: string[] = [];
    start({
      listDisks: async () => ['C:', 'D:', 'E:'],
      diskPercent: name => {
        asked.push(name);
        if (name === 'D:') return Promise.reject(new Error('not ready'));
        if (name === 'E:') return new Promise(resolve => { answer = resolve; });
        return Promise.resolve(90.1);
      },
    });
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(sampler.get().disks).toEqual([{ name: 'C:', percent: 90, alert: true }]);
    expect(asked.filter(name => name === 'E:')).toHaveLength(1);
    expect(asked.filter(name => name === 'C:').length).toBeGreaterThan(1);

    answer(10);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(asked.filter(name => name === 'E:')).toHaveLength(2);
    answer(30);
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(sampler.get().disks.map(disk => disk.name)).toEqual(['C:', 'E:']);
  });

  it('keeps the known disks when a later lookup fails, and retries it sooner', async () => {
    const listDisks = vi.fn<() => Promise<string[]>>()
      .mockResolvedValueOnce(['C:'])
      .mockRejectedValueOnce(new Error('lookup failed'))
      .mockResolvedValue(['C:', 'D:']);
    start({ listDisks, diskPercent: async () => 40 });
    await vi.advanceTimersByTimeAsync(31 * MINUTE);
    expect(listDisks).toHaveBeenCalledTimes(2);
    expect(sampler.get().disks.map(disk => disk.name)).toEqual(['C:']);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(sampler.get().disks.map(disk => disk.name)).toEqual(['C:', 'D:']);
  });

  it('announces changes only, and stop ends every timer, also during a lookup', async () => {
    let finishLookup: (names: string[]) => void = () => {};
    start({ listDisks: () => new Promise(resolve => { finishLookup = resolve; }) });
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    const changed = vi.fn();
    sampler.on('changed', changed);
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(changed).not.toHaveBeenCalled();
    ram = 60;
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(changed).toHaveBeenCalledExactlyOnceWith(sampler.get());

    sampler.stop();
    finishLookup(['C:']);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('parseFixedDisks', () => {
  it('keeps fixed drives only', () => {
    // removable 2, fixed 3, network 4, optical 5
    expect(parseFixedDisks('X:\\ 3\r\nE:\\ 2\r\nC:\\ 3\r\nN:\\ 4\r\nO:\\ 5\r\n')).toEqual(['C:', 'X:']);
  });
});
