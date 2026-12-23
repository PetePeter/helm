/**
 * Recovery for late or lost pushes (docs/push-heartbeat.md): ask main by call
 * whether pushes still arrive, and while they do not, fetch the state by call.
 */

import { eventsClient } from '../ipc/clients.js';
import type { PushStatus } from '../../src/types/push-heartbeat.js';

export const CHECK_INTERVAL_MS = 30_000;
export const MIN_REFETCH_GAP_MS = 60_000;
export const MAX_REFETCH_GAP_MS = 30 * 60_000;
/** Longest wait for one call or source; the others then get their turn. */
export const SOURCE_LIMIT_MS = 60_000;
/** Pause this many times as long as the last round took: a slow window gets at most ~5% extra work. */
const BACKOFF_FACTOR = 20;

export interface PushWatchDeps {
  getStatus: () => Promise<PushStatus>;
  /** What to fetch, each on its own: one that fails or hangs does not hold up the rest. */
  sources: Record<string, () => Promise<void>>;
}

export interface PushWatch {
  /**
   * True from the first fetch in a late period until pushes are in time again.
   * A push may then be older than what was fetched: use it as a sign to read
   * again, never for its content.
   */
  distrustsPushes: () => boolean;
  stop: () => void;
}

/** Reject when the promise takes too long; its later result is ignored. */
export function withinLimit<T>(promise: Promise<T>, limitMs = SOURCE_LIMIT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${limitMs / 1000} s`)), limitMs);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

export function startPushWatch({ getStatus, sources }: PushWatchDeps): PushWatch {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let distrust = false;
  // Outlives the late period by one complete fetch: pushes sent during it may be lost for good.
  let stale = false;
  let seenPeriod: number | null = null;
  let lastRefetchAt = 0;
  let nextRefetchAt = 0;
  const runningSince = new Map<string, number>();

  async function runSource(name: string, fetchSource: () => Promise<void>): Promise<boolean> {
    // An earlier run still hangs: do not pile another one on top, unless its answer is surely lost.
    const since = runningSince.get(name);
    if (since !== undefined && Date.now() - since < MAX_REFETCH_GAP_MS) return false;
    const began = Date.now();
    runningSince.set(name, began);
    try {
      await withinLimit(fetchSource().finally(() => {
        if (runningSince.get(name) === began) runningSince.delete(name);
      }));
      return true;
    } catch (error) {
      console.warn(`[PushWatch] Could not fetch ${name}, trying again later:`, error);
      return false;
    }
  }

  async function check(): Promise<void> {
    const began = Date.now();
    const { late, period } = await withinLimit(getStatus());
    if (stopped) return;
    if (late || (seenPeriod !== null && period !== seenPeriod)) stale = true;
    seenPeriod = period;
    // Main has seen a fresh beat, so every older push has been handled already.
    // What was skipped until now must be fetched soon, not after a long pause.
    if (!late && distrust) {
      distrust = false;
      nextRefetchAt = Math.min(nextRefetchAt, lastRefetchAt + MIN_REFETCH_GAP_MS);
    }
    if (!stale || Date.now() < nextRefetchAt) return;

    if (late) distrust = true;
    let complete = true;
    for (const [name, fetchSource] of Object.entries(sources)) {
      if (!await runSource(name, fetchSource)) complete = false;
      if (stopped) return;
    }
    if (complete) stale = late;
    const pause = (Date.now() - began) * BACKOFF_FACTOR;
    lastRefetchAt = Date.now();
    nextRefetchAt = lastRefetchAt + Math.min(MAX_REFETCH_GAP_MS, Math.max(MIN_REFETCH_GAP_MS, pause));
  }

  // The next round is planned only after this one ended, so calls never pile up.
  async function round(): Promise<void> {
    try {
      await check();
    } catch (error) {
      // Without calls, pushes are all there is.
      distrust = false;
      console.warn('[PushWatch] Check failed, trying again later:', error);
    }
    if (!stopped) timer = setTimeout(() => { void round(); }, CHECK_INTERVAL_MS);
  }
  void round();

  return {
    distrustsPushes: () => distrust && !stopped,
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

/** Confirm main's beats, and fetch the sources by call while they are late. */
export function watchPushes(sources: PushWatchDeps['sources']): PushWatch {
  const unsubscribe = eventsClient.onPushHeartbeat?.((sentAt) => {
    // A failed confirmation needs no handling: main then sees the beat as unconfirmed.
    eventsClient.pushHeartbeatConfirm(sentAt).catch(() => undefined);
  });
  const watch = startPushWatch({
    getStatus: async () => (await eventsClient.pushHeartbeatStatus?.()) ?? { late: false, period: 0 },
    sources,
  });
  return {
    distrustsPushes: watch.distrustsPushes,
    stop: () => {
      unsubscribe?.();
      watch.stop();
    },
  };
}
