/**
 * Watches whether pushes (webContents.send) reach the main window in time.
 *
 * A push that is late or lost is invisible to both sides: main believes it was
 * sent, the window shows an old state. So main sends a small beat, the window
 * confirms it by a call, and main says so once when confirmations stay away.
 * This detects the fault and lets the window recover; it does not explain it.
 * See docs/push-heartbeat.md.
 */

import type { PushStatus } from '../types/push-heartbeat.js';

export const HEARTBEAT_INTERVAL_MS = 15_000;
/** Without a confirmed beat this recent, pushes count as late. */
export const HEARTBEAT_LATE_MS = 60_000;
/** A beat confirmed this fast ends a late period; old beats trickling in do not. */
const FRESH_MS = 2 * HEARTBEAT_INTERVAL_MS;
/** Ticks further apart than this: the PC slept or main itself stood still. */
const STALL_MS = 2 * HEARTBEAT_INTERVAL_MS;

export interface PushHeartbeatDeps {
  /** Push one beat; the window hands the same value to `confirm`. */
  send: (sentAt: number) => void;
  /** False while silence proves nothing: no window, hidden, minimised, loading or crashed. */
  canJudge: () => boolean;
  log: { warn: (message: string) => void; info: (message: string) => void };
}

export class PushHeartbeat {
  private timer: ReturnType<typeof setInterval> | null = null;
  private listening = false;
  private late = false;
  private period = 0;
  private lateSince = 0;
  private lastTick = 0;
  private lastSent = 0;
  private lastConfirmed: number | null = null;
  /** Silence is measured from here: the newest confirmed beat, or the end of a time we could not judge. */
  private silentSince = 0;

  constructor(private readonly deps: PushHeartbeatDeps) {}

  start(): void {
    if (this.timer) return;
    this.lastTick = this.silentSince = Date.now();
    this.timer = setInterval(() => this.tick(), HEARTBEAT_INTERVAL_MS);
    this.timer.unref?.();
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** The window listens for beats; before that, silence is normal. */
  windowReady(): void {
    if (this.listening) return;
    this.listening = true;
    this.silentSince = Date.now();
  }

  /** The page is gone (reload, crash, new window): judge again only when the next one listens. */
  windowGone(): void {
    this.listening = false;
    this.late = false;
    this.lastConfirmed = null;
  }

  status(): PushStatus {
    return { late: this.late, period: this.period };
  }

  confirm(sentAt: unknown): void {
    if (typeof sentAt !== 'number' || !(sentAt <= this.lastSent)) return;
    this.silentSince = Math.max(this.silentSince, sentAt);
    this.lastConfirmed = Math.max(this.lastConfirmed ?? 0, sentAt);
    const now = Date.now();
    if (!this.late || now - sentAt > FRESH_MS) return;
    this.late = false;
    this.deps.log.info(`[PushHeartbeat] Pushes reach the main window in time again, ${seconds(now - this.lateSince)} s after the warning`);
  }

  private tick(): void {
    const now = Date.now();
    const sinceLastTick = now - this.lastTick;
    this.lastTick = now;
    const stalled = sinceLastTick < 0 || sinceLastTick > STALL_MS;
    if (!this.listening || stalled || !this.deps.canJudge()) {
      this.silentSince = now;
    } else if (!this.late && now - this.silentSince > HEARTBEAT_LATE_MS) {
      this.late = true;
      this.period++;
      this.lateSince = now;
      const last = this.lastConfirmed === null ? 'none so far' : `sent ${new Date(this.lastConfirmed).toISOString()}`;
      this.deps.log.warn(`[PushHeartbeat] Pushes to the main window are late or lost: nothing confirmed for ${seconds(now - this.silentSince)} s (last confirmed beat: ${last}). The window now fetches its state by call.`);
    }
    this.lastSent = now;
    this.deps.send(now);
  }
}

function seconds(ms: number): number {
  return Math.round(ms / 1000);
}
