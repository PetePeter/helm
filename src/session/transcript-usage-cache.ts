/**
 * Remembers what a CLI transcript's tail last said about context usage, so
 * asking again costs nothing while the transcript is unchanged.
 *
 * Why: `session_list` is polled about once a second by the phone and by every
 * manager session, and each row's context size lives in a transcript that grows
 * to hundreds of MB. Reading its tail on every call put N x 2-13 ms of
 * synchronous file I/O on the main thread (the UI thread) per call.
 *
 * Two ways in, for two kinds of caller:
 *  - `latest()` never touches the disk. It answers from memory and, when the
 *    entry is missing or old, refreshes it in the background (stale while
 *    revalidate). For lists, where a reading a couple of seconds old is fine.
 *  - `read()` checks one `stat` (size + mtime) and reads the tail only when the
 *    file changed. For a single session whose answer must be current.
 *
 * Entries are keyed by path and valid while size and mtime are unchanged;
 * transcripts are append-only, so any new reply changes the size.
 */

import { statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import {
  readTranscriptUsageDetails,
  readTranscriptUsageDetailsAsync,
  type TranscriptUsageResult,
} from './transcript-usage.js';

export interface TranscriptFileStamp {
  size: number;
  mtimeMs: number;
}

/** The filesystem the cache looks through, so tests can count what it costs. */
export interface TranscriptUsageIo {
  /** `undefined` when the file is missing or unreadable. */
  statSync(path: string): TranscriptFileStamp | undefined;
  readSync(path: string, tailBytes?: number): TranscriptUsageResult;
  stat(path: string): Promise<TranscriptFileStamp | undefined>;
  read(path: string, tailBytes?: number): Promise<TranscriptUsageResult>;
}

export const fsTranscriptIo: TranscriptUsageIo = {
  statSync(path) {
    try {
      const stats = statSync(path, { throwIfNoEntry: false });
      return stats ? { size: stats.size, mtimeMs: stats.mtimeMs } : undefined;
    } catch {
      return undefined;
    }
  },
  readSync: (path, tailBytes) => readTranscriptUsageDetails(path, tailBytes),
  async stat(path) {
    try {
      const stats = await stat(path);
      return { size: stats.size, mtimeMs: stats.mtimeMs };
    } catch {
      return undefined;
    }
  },
  read: (path, tailBytes) => readTranscriptUsageDetailsAsync(path, tailBytes),
};

export interface TranscriptUsageCacheOptions {
  io?: TranscriptUsageIo;
  /** How old an entry may be before `latest()` re-checks the file in the background. */
  revalidateAfterMs?: number;
  /** How long to leave a file alone after it existed but could not be read (a lock, an antivirus scan). */
  retryBackoffMs?: number;
  /** Paths remembered at once; the one used longest ago is forgotten first. Sessions come and go, paths pile up. */
  maxEntries?: number;
  /** Defaults to the transcript reader's own bound. */
  tailBytes?: number;
  now?: () => number;
}

interface Entry {
  stamp: TranscriptFileStamp | undefined;
  result: TranscriptUsageResult;
  /** When the file was last compared with this entry. */
  checkedAt: number;
  /**
   * Set when the file was there but could not be read. Such an entry says
   * nothing about the file's contents, so it is never a hit: it only holds the
   * last good result to serve, and the time before which to leave the file alone.
   */
  retryAt?: number;
}

export type TranscriptUsageChangeListener = (path: string, result: TranscriptUsageResult) => void;

const UNAVAILABLE: TranscriptUsageResult = { status: 'unavailable' };

function sameStamp(a: TranscriptFileStamp | undefined, b: TranscriptFileStamp | undefined): boolean {
  if (!a || !b) return a === b;
  return a.size === b.size && a.mtimeMs === b.mtimeMs;
}

/** Whether two readings say the same thing about context (what a row shows). */
function sameReading(a: TranscriptUsageResult, b: TranscriptUsageResult): boolean {
  if (a.status !== b.status) return false;
  if (a.status !== 'usage' || b.status !== 'usage') return true;
  return a.usage.contextTokens === b.usage.contextTokens
    && a.usage.contextWindow === b.usage.contextWindow
    && a.measuredAtIso === b.measuredAtIso;
}

export class TranscriptUsageCache {
  private readonly entries = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<TranscriptUsageResult>>();
  private readonly listeners = new Set<TranscriptUsageChangeListener>();
  private readonly io: TranscriptUsageIo;
  private readonly revalidateAfterMs: number;
  private readonly retryBackoffMs: number;
  private readonly maxEntries: number;
  private readonly tailBytes: number | undefined;
  private readonly now: () => number;

  constructor(options: TranscriptUsageCacheOptions = {}) {
    this.io = options.io ?? fsTranscriptIo;
    this.revalidateAfterMs = options.revalidateAfterMs ?? 2_000;
    this.retryBackoffMs = options.retryBackoffMs ?? 1_000;
    this.maxEntries = options.maxEntries ?? 512;
    this.tailBytes = options.tailBytes;
    this.now = options.now ?? Date.now;
  }

  /**
   * The current usage, validated against the file's size and mtime: one stat,
   * and a tail read only if the transcript changed since the last look.
   */
  read(path: string): TranscriptUsageResult {
    const entry = this.entries.get(path);
    if (entry && this.backingOff(entry)) return this.touch(path, entry).result;

    const stamp = this.io.statSync(path);
    if (entry && entry.retryAt === undefined && sameStamp(entry.stamp, stamp)) {
      entry.checkedAt = this.now();
      return this.touch(path, entry).result;
    }
    const result = stamp ? this.io.readSync(path, this.tailBytes) : UNAVAILABLE;
    return this.settle(path, entry, stamp, result);
  }

  /**
   * The last known usage, with no file I/O. Undefined if this path was never
   * read. An entry that is missing or older than `revalidateAfterMs` is
   * refreshed in the background, so the next call sees any change.
   */
  latest(path: string): TranscriptUsageResult | undefined {
    const entry = this.entries.get(path);
    if (!entry || this.now() - entry.checkedAt >= this.revalidateAfterMs) void this.refresh(path);
    return entry ? this.touch(path, entry).result : undefined;
  }

  /** Bring one path up to date without blocking: a stat, then a tail read only if it changed. */
  refresh(path: string): Promise<TranscriptUsageResult> {
    const running = this.inflight.get(path);
    if (running) return running;
    const task = this.revalidate(path).finally(() => this.inflight.delete(path));
    this.inflight.set(path, task);
    return task;
  }

  /** Resolves once every background refresh started so far has landed. */
  async whenIdle(): Promise<void> {
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight.values()]);
  }

  /** Called with a path whenever a read changes what it says about context. Returns the unsubscribe. */
  onChange(listener: TranscriptUsageChangeListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  forget(path: string): void {
    this.entries.delete(path);
  }

  private async revalidate(path: string): Promise<TranscriptUsageResult> {
    try {
      const prior = this.entries.get(path);
      if (prior && this.backingOff(prior)) {
        prior.checkedAt = this.now(); // so `latest()` is not asking again on every call
        return prior.result;
      }
      const stamp = await this.io.stat(path);
      const entry = this.entries.get(path);
      if (entry && entry.retryAt === undefined && sameStamp(entry.stamp, stamp)) {
        entry.checkedAt = this.now();
        return entry.result;
      }
      const result = stamp ? await this.io.read(path, this.tailBytes) : UNAVAILABLE;
      // A synchronous read may have stored a newer look while this one was in flight.
      const current = this.entries.get(path);
      if (current?.stamp && stamp && current.stamp.mtimeMs > stamp.mtimeMs) return current.result;
      return this.settle(path, current, stamp, result);
    } catch {
      // The cache must never throw into a list call: keep what is known.
      return this.entries.get(path)?.result ?? UNAVAILABLE;
    }
  }

  private backingOff(entry: Entry): boolean {
    return entry.retryAt !== undefined && this.now() < entry.retryAt;
  }

  /**
   * Record a look at the file. A file that is there but would not read is not
   * the same as a file with nothing in it: remember the last good reading (a
   * locked transcript must not blank a row or let the tracker clear its
   * snapshot), and try again after a backoff rather than treating the failure
   * as the file's state.
   */
  private settle(
    path: string,
    prior: Entry | undefined,
    stamp: TranscriptFileStamp | undefined,
    result: TranscriptUsageResult,
  ): TranscriptUsageResult {
    const now = this.now();
    if (stamp && result.status === 'unavailable') {
      const held = prior?.result ?? UNAVAILABLE;
      this.put(path, { stamp, result: held, checkedAt: now, retryAt: now + this.retryBackoffMs });
      return held;
    }
    this.put(path, { stamp, result, checkedAt: now });
    if (!prior || !sameReading(prior.result, result)) this.notify(path, result);
    return result;
  }

  /** Mark as just used, so eviction takes the path nobody has asked about for longest. */
  private touch(path: string, entry: Entry): Entry {
    this.entries.delete(path);
    this.entries.set(path, entry);
    return entry;
  }

  private put(path: string, entry: Entry): void {
    this.touch(path, entry);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  private notify(path: string, result: TranscriptUsageResult): void {
    for (const listener of this.listeners) {
      try {
        listener(path, result);
      } catch {
        // A broken observer must not break a read.
      }
    }
  }
}

/** One per process: the hook-driven tracker and the session list then share what either has read. */
export const sharedTranscriptUsageCache = new TranscriptUsageCache();
