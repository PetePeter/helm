/**
 * The write-behind scheduler under every coalesced store. The store tests cover
 * it end to end; these pin its timing and ordering rules on their own, because
 * the failure modes (a stale write landing last, a retry loop) only show up
 * under timing the stores rarely hit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoalescedFlusher, type FlushWork } from '../src/session/coalesced-flusher.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/** A store stand-in whose async write takes `writeMs` of fake time and can be made to fail. */
class FakeWork implements FlushWork {
  pending = 0;
  log: string[] = [];
  failNext = 0;
  writing = false;
  overlapped = false;
  constructor(private readonly writeMs = 50) {}

  hasPending(): boolean { return this.pending > 0; }

  async flush(): Promise<boolean> {
    if (this.writing) this.overlapped = true;
    this.writing = true;
    const batch = this.pending;
    await new Promise(resolve => setTimeout(resolve, this.writeMs));
    this.writing = false;
    if (this.failNext > 0) { this.failNext--; this.log.push(`failed(${batch})`); return false; }
    this.pending -= batch;
    this.log.push(`wrote(${batch})`);
    return true;
  }

  flushSync(): boolean {
    if (this.writing) this.overlapped = true;
    this.log.push(`sync(${this.pending})`);
    this.pending = 0;
    return true;
  }
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const make = (work: FakeWork) => new CoalescedFlusher(work, { coalesceMs: 1000, retryMs: 500, label: 'test' });

describe('CoalescedFlusher', () => {
  it('turns a burst of changes into one write after the quiet window', async () => {
    const work = new FakeWork();
    const flusher = make(work);
    for (let i = 0; i < 100; i++) { work.pending++; flusher.schedule(); }

    await vi.advanceTimersByTimeAsync(999);
    expect(work.log).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(work.log).toEqual(['wrote(100)']);
  });

  it('changes that arrive during a write get their own write afterwards, never an overlapping one', async () => {
    const work = new FakeWork(500);
    const flusher = make(work);
    work.pending = 1; flusher.schedule();
    await vi.advanceTimersByTimeAsync(1100); // first write now in flight
    work.pending++; flusher.schedule();
    await vi.advanceTimersByTimeAsync(5000);

    expect(work.log).toEqual(['wrote(1)', 'wrote(1)']);
    expect(work.overlapped).toBe(false);
  });

  it('retries a failed write with a growing delay, then recovers', async () => {
    const work = new FakeWork(10);
    const flusher = make(work);
    work.failNext = 2;
    work.pending = 1; flusher.schedule();

    await vi.advanceTimersByTimeAsync(1100);              // fails (1st)
    expect(work.log).toEqual(['failed(1)']);
    await vi.advanceTimersByTimeAsync(600);               // retry after 500 ms: fails (2nd)
    expect(work.log).toEqual(['failed(1)', 'failed(1)']);
    await vi.advanceTimersByTimeAsync(600);               // next delay is 1000 ms, not yet
    expect(work.log).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(work.log).toEqual(['failed(1)', 'failed(1)', 'wrote(1)']);
    expect(work.hasPending()).toBe(false);
  });

  it('drain waits for the write in flight before writing the rest synchronously', async () => {
    const work = new FakeWork(500);
    const flusher = make(work);
    work.pending = 1; flusher.schedule();
    await vi.advanceTimersByTimeAsync(1100); // write in flight
    work.pending++;

    const drained = flusher.drain();
    await vi.advanceTimersByTimeAsync(600);
    await drained;

    expect(work.log).toEqual(['wrote(1)', 'sync(1)']);
    expect(work.overlapped).toBe(false);
  });

  it('drain with nothing pending writes nothing', async () => {
    const work = new FakeWork();
    await make(work).drain();
    expect(work.log).toEqual([]);
  });

  it('flushNow skips the window', async () => {
    const work = new FakeWork(10);
    const flusher = make(work);
    work.pending = 3; flusher.schedule();
    const done = flusher.flushNow();
    await vi.advanceTimersByTimeAsync(20);
    await done;
    expect(work.log).toEqual(['wrote(3)']);
  });

  it('scheduleSoon writes without waiting out the window, even while one is already pending', async () => {
    const work = new FakeWork(10);
    const flusher = make(work);
    work.pending = 1; flusher.schedule(); // a draft-style change: waits 1000 ms
    await vi.advanceTimersByTimeAsync(100);
    work.pending++; flusher.scheduleSoon(); // a save: must not wait for the rest of that window

    await vi.advanceTimersByTimeAsync(50);
    expect(work.log).toEqual(['wrote(2)']);
  });

  it('a scheduleSoon that arrives during a write follows it at once, not after the window', async () => {
    const work = new FakeWork(500);
    const flusher = make(work);
    work.pending = 1; flusher.scheduleSoon();
    await vi.advanceTimersByTimeAsync(100); // in flight
    work.pending++; flusher.scheduleSoon();

    await vi.advanceTimersByTimeAsync(450);
    expect(work.log).toEqual(['wrote(1)']);
    await vi.advanceTimersByTimeAsync(600);
    expect(work.log).toEqual(['wrote(1)', 'wrote(1)']);
    expect(work.overlapped).toBe(false);
  });
});
