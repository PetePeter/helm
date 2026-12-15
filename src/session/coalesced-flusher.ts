/**
 * CoalescedFlusher — the write-behind half of a persisted store.
 *
 * A store that rewrites its file on every change makes cost scale with
 * (change rate x store size) on the main thread. This runs the write off the
 * main thread and gives shutdown a way to wait for it. Changes come in two
 * urgencies: `scheduleSoon` (a save: written on the next turn, so a burst in the
 * same turn is still one write, but nothing waits on a timer) and `schedule`
 * (high-frequency, low-value changes such as a draft autosave: one write after a
 * quiet window).
 *
 * The store owns WHAT is pending and HOW it is written; the flusher owns WHEN.
 * One write is in flight at a time, so a later write can never be overtaken by
 * an earlier one. A failed write leaves its work pending and is retried with a
 * growing delay instead of spinning.
 */

import { logger } from '../utils/logger.js';

export interface FlushWork {
  hasPending(): boolean;
  /** Write what is pending without blocking. Resolves false when some of it failed and stays pending. */
  flush(): Promise<boolean>;
  /** Write what is pending, blocking. Only called when nothing is in flight. */
  flushSync(): boolean;
}

export interface CoalescedFlusherOptions {
  /** Quiet window after the first change before the write starts. */
  coalesceMs: number;
  /** First retry delay after a failed write; doubles per consecutive failure. */
  retryMs?: number;
  /** Names the store in log lines. */
  label: string;
}

const MAX_RETRY_MS = 60_000;

export class CoalescedFlusher {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerDue = 0;
  private inFlight: Promise<void> | null = null;
  private failures = 0;
  /** An urgent change arrived while a write was in flight: follow it up at once. */
  private soon = false;

  constructor(private readonly work: FlushWork, private readonly options: CoalescedFlusherOptions) {}

  /** Something became pending that can wait: write after the window, however many changes land in it. */
  schedule(): void {
    this.arm(this.options.coalesceMs);
  }

  /** Something became pending that must not wait for a window: write on the next turn. */
  scheduleSoon(): void {
    if (this.inFlight) this.soon = true;
    else this.arm(0);
  }

  /** Write what is pending without waiting for the window; resolves when that write has landed. */
  flushNow(): Promise<void> {
    this.cancelTimer();
    return this.start();
  }

  /**
   * Shutdown: wait out the write in flight, then write the rest synchronously.
   * Waiting first matters — a blocking write racing a still-running one could be
   * overwritten by the older bytes when the slower write lands last.
   */
  async drain(): Promise<void> {
    this.cancelTimer();
    while (this.inFlight) await this.inFlight;
    if (this.work.hasPending() && !this.work.flushSync()) {
      logger.error(`[${this.options.label}] Shutdown flush left changes unwritten`);
    }
  }

  /** True while an async write is running: a blocking write must not be started over it. */
  get busy(): boolean {
    return this.inFlight !== null;
  }

  dispose(): void {
    this.cancelTimer();
  }

  private arm(delayMs: number): void {
    const due = Date.now() + delayMs;
    if (this.timer) {
      if (due >= this.timerDue) return; // an earlier write is already due
      clearTimeout(this.timer);
    }
    this.timerDue = due;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.start();
    }, delayMs);
    this.timer.unref?.();
  }

  private cancelTimer(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private start(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    if (!this.work.hasPending()) return Promise.resolve();
    const run = this.work.flush().catch((error: unknown) => {
      logger.error(`[${this.options.label}] Write failed: ${String(error)}`);
      return false;
    }).then(ok => {
      this.inFlight = null;
      this.failures = ok ? 0 : this.failures + 1;
      const soon = this.soon;
      this.soon = false;
      if (this.work.hasPending()) {
        const retry = (this.options.retryMs ?? 5_000) * 2 ** Math.max(0, this.failures - 1);
        this.arm(!ok ? Math.min(MAX_RETRY_MS, retry) : soon ? 0 : this.options.coalesceMs);
      }
    });
    this.inFlight = run;
    return run;
  }
}
