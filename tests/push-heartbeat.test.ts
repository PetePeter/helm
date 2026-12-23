import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PushHeartbeat, HEARTBEAT_INTERVAL_MS, HEARTBEAT_LATE_MS } from '../src/electron/push-heartbeat.js';

/** A window that confirms each beat `delayMs` after it was sent; null = pushes never arrive. */
function setup(initialDelay: number | null = 0) {
  const window = { delayMs: initialDelay, visible: true };
  const warnings: string[] = [];
  const infos: string[] = [];
  const beats: number[] = [];
  const heartbeat: PushHeartbeat = new PushHeartbeat({
    send: sentAt => {
      beats.push(sentAt);
      if (window.delayMs !== null) setTimeout(() => heartbeat.confirm(sentAt), window.delayMs);
    },
    canJudge: () => window.visible,
    log: { warn: message => { warnings.push(message); }, info: message => { infos.push(message); } },
  });
  heartbeat.start();
  heartbeat.windowReady();
  return { heartbeat, window, warnings, infos, beats };
}

const minutes = (n: number) => n * 60_000;

describe('PushHeartbeat', () => {
  let current: ReturnType<typeof setup> | null = null;
  const start = (delay: number | null = 0) => (current = setup(delay));

  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000_000); });
  afterEach(() => { current?.heartbeat.dispose(); current = null; vi.useRealTimers(); });

  it('stays silent while pushes are confirmed', () => {
    const { heartbeat, warnings, beats } = start(200);
    vi.advanceTimersByTime(minutes(30));
    expect(beats.length).toBeGreaterThan(100);
    expect(warnings).toEqual([]);
    expect(heartbeat.status().late).toBe(false);
  });

  it('warns once when pushes stop arriving, however long it lasts', () => {
    const { heartbeat, window, warnings } = start();
    vi.advanceTimersByTime(minutes(5));
    window.delayMs = null;
    vi.advanceTimersByTime(HEARTBEAT_LATE_MS - HEARTBEAT_INTERVAL_MS);
    expect(warnings).toEqual([]);
    vi.advanceTimersByTime(minutes(120));
    expect(warnings).toHaveLength(1);
    expect(heartbeat.status().late).toBe(true);
  });

  it('warns once when pushes arrive, but minutes late', () => {
    const { heartbeat, warnings } = start(minutes(3));
    vi.advanceTimersByTime(minutes(60));
    expect(warnings).toHaveLength(1);
    expect(heartbeat.status().late).toBe(true);
  });

  it('is late until a fresh beat is confirmed; old ones trickling in do not count', () => {
    const { heartbeat, window, warnings, infos } = start(null);
    const oldBeat = Date.now() + HEARTBEAT_INTERVAL_MS;
    vi.advanceTimersByTime(minutes(5));
    heartbeat.confirm(oldBeat);
    expect(heartbeat.status().late).toBe(true);
    window.delayMs = 0;
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS + 1);
    expect(heartbeat.status().late).toBe(false);
    expect(infos).toHaveLength(1);

    window.delayMs = null;
    vi.advanceTimersByTime(minutes(5));
    expect(warnings).toHaveLength(2);
  });

  it('does not warn about a hidden window, and waits the full limit once it is shown', () => {
    const { window, warnings } = start();
    window.visible = false;
    window.delayMs = null;
    vi.advanceTimersByTime(minutes(60));
    expect(warnings).toEqual([]);
    window.visible = true;
    vi.advanceTimersByTime(HEARTBEAT_LATE_MS - HEARTBEAT_INTERVAL_MS);
    expect(warnings).toEqual([]);
    vi.advanceTimersByTime(minutes(1));
    expect(warnings).toHaveLength(1);
  });

  it('does not warn after the PC slept with a beat still unconfirmed', () => {
    const { window, warnings } = start();
    window.delayMs = null;
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
    vi.setSystemTime(Date.now() + minutes(8 * 60));
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
    window.delayMs = 0;
    vi.advanceTimersByTime(minutes(10));
    expect(warnings).toEqual([]);
  });

  it('keeps working after the clock is set back', () => {
    const { window, warnings } = start();
    vi.advanceTimersByTime(minutes(1));
    vi.setSystemTime(Date.now() - minutes(60));
    vi.advanceTimersByTime(minutes(1));
    expect(warnings).toEqual([]);
    window.delayMs = null;
    vi.advanceTimersByTime(minutes(3));
    expect(warnings).toHaveLength(1);
  });

  it('does not judge before the window says it listens', () => {
    const warn = vi.fn();
    const heartbeat = new PushHeartbeat({ send: () => {}, canJudge: () => true, log: { warn, info: vi.fn() } });
    heartbeat.start();
    vi.advanceTimersByTime(minutes(10));
    expect(warn).not.toHaveBeenCalled();
    heartbeat.windowReady();
    vi.advanceTimersByTime(minutes(2));
    expect(warn).toHaveBeenCalledTimes(1);
    heartbeat.dispose();
  });

  it('counts late periods, so one that ended between two questions is still noticed', () => {
    const { heartbeat, window } = start();
    vi.advanceTimersByTime(minutes(1));
    const before = heartbeat.status();
    window.delayMs = null;
    vi.advanceTimersByTime(minutes(2));
    window.delayMs = 0;
    vi.advanceTimersByTime(minutes(1));
    expect(before.late).toBe(false);
    expect(heartbeat.status()).toEqual({ late: false, period: before.period + 1 });
  });

  it('gives a new page the full limit from when it listens, whatever the old page left behind', () => {
    const { heartbeat, window, warnings } = start();
    window.delayMs = null;
    vi.advanceTimersByTime(HEARTBEAT_LATE_MS);
    heartbeat.windowGone();
    vi.advanceTimersByTime(minutes(5));
    expect(warnings).toEqual([]);
    heartbeat.windowReady();
    vi.advanceTimersByTime(HEARTBEAT_LATE_MS - HEARTBEAT_INTERVAL_MS);
    expect(warnings).toEqual([]);
    vi.advanceTimersByTime(minutes(1));
    expect(warnings).toHaveLength(1);
    heartbeat.windowGone();
    expect(heartbeat.status().late).toBe(false);
  });

  it('ignores a confirmation of a beat it never sent', () => {
    const { heartbeat, warnings } = start(null);
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
    for (const bad of [Date.now() + minutes(600), Number.NaN, 'x', undefined]) heartbeat.confirm(bad);
    vi.advanceTimersByTime(minutes(3));
    expect(warnings).toHaveLength(1);
  });
});
