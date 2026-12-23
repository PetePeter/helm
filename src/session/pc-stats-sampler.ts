/**
 * Measures the PC's CPU, RAM and local fixed disks for every window and phone
 * (docs/pc-stats.md). One per app. Emits `changed` with the full PcStats.
 */

import { EventEmitter } from 'node:events';
import { statfs } from 'node:fs/promises';
import { cpus, freemem, totalmem } from 'node:os';
import type { PcDisk, PcMeter, PcStats } from '../types/pc-stats.js';
import { logger } from '../utils/logger.js';
import { listFixedDisks } from './fixed-disks.js';

const SAMPLE_MS = 5_000;
/** A longer silence than this means the PC slept: the old CPU reading says nothing about now. */
const SAMPLE_GAP_MS = 60_000;
const DISK_POLL_MS = 60_000;
const DISK_TIMEOUT_MS = 5_000;
/** The lookup starts a process, so it stays out of the busy app start. */
const DISK_LIST_DELAY_MS = 5_000;
const DISK_LIST_REFRESH_MS = 30 * 60_000;
const DISK_LIST_RETRY_MS = 5 * 60_000;
const SLOT_MS = 5 * 60_000;
const SLOT_COUNT = 24;
const ALERT_ABOVE = 90;

export interface CpuTimes { idle: number; total: number }

export interface PcStatsReaders {
  now: () => number;
  /** CPU time since boot, summed over all cores. */
  cpuTimes: () => CpuTimes;
  /** Percent of memory in use. */
  ramPercent: () => number;
  listDisks: () => Promise<string[]>;
  /** Percent of one disk in use. May hang or reject. */
  diskPercent: (name: string) => Promise<number>;
}

const systemReaders: PcStatsReaders = {
  now: Date.now,
  cpuTimes: () => {
    let idle = 0;
    let total = 0;
    for (const { times } of cpus()) {
      idle += times.idle;
      total += times.user + times.nice + times.sys + times.idle + times.irq;
    }
    return { idle, total };
  },
  ramPercent: () => {
    if (process.platform === 'darwin' && typeof process.getSystemMemoryInfo === 'function') {
      // Plain "free" leaves out the cache macOS hands back on demand, and would always look full.
      const { total, free, fileBacked, purgeable } = process.getSystemMemoryInfo();
      return 100 * (1 - (free + fileBacked + purgeable) / total);
    }
    return 100 * (1 - freemem() / totalmem());
  },
  listDisks: listFixedDisks,
  diskPercent: async name => {
    const { blocks, bavail } = await statfs(name === '/' ? name : `${name}\\`);
    return 100 * (1 - bavail / blocks);
  },
};

const isAlert = (percent: number): boolean => percent > ALERT_ABOVE;
const whole = (percent: number): number => Math.min(100, Math.max(0, Math.round(percent)));

/** 5-minute averages of the last 2 hours, by slot number since the epoch. */
class SlotHistory {
  private readonly slots = new Map<number, { sum: number; count: number }>();

  add(now: number, percent: number): void {
    const current = Math.floor(now / SLOT_MS);
    const slot = this.slots.get(current) ?? { sum: 0, count: 0 };
    slot.sum += percent;
    slot.count += 1;
    this.slots.set(current, slot);
    // Newer slots exist when the clock was set back.
    for (const key of this.slots.keys()) {
      if (key > current || key <= current - SLOT_COUNT) this.slots.delete(key);
    }
  }

  averages(now: number): Array<number | null> {
    const oldest = Math.floor(now / SLOT_MS) - SLOT_COUNT + 1;
    return Array.from({ length: SLOT_COUNT }, (_, i) => {
      const slot = this.slots.get(oldest + i);
      return slot ? whole(slot.sum / slot.count) : null;
    });
  }
}

export class PcStatsSampler extends EventEmitter<{ changed: [PcStats] }> {
  private readonly readers: PcStatsReaders;
  private readonly cpuHistory = new SlotHistory();
  private readonly ramHistory = new SlotHistory();
  private stats: PcStats = { cpu: null, ram: null, disks: [] };
  private lastCpu: (CpuTimes & { at: number }) | undefined;
  private diskNames: string[] = [];
  /** Disks whose read has not returned yet, possibly long after its time limit. */
  private readonly pendingDisks = new Set<string>();
  private pollingDisks = false;
  private running = false;
  private sampleTimer: NodeJS.Timeout | undefined;
  private diskTimer: NodeJS.Timeout | undefined;
  private listTimer: NodeJS.Timeout | undefined;

  constructor(readers: Partial<PcStatsReaders> = {}) {
    super();
    this.readers = { ...systemReaders, ...readers };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.sample();
    this.sampleTimer = setInterval(() => this.sample(), SAMPLE_MS);
    this.diskTimer = setInterval(() => void this.pollDisks(), DISK_POLL_MS);
    this.scheduleDiskList(DISK_LIST_DELAY_MS);
  }

  stop(): void {
    this.running = false;
    clearInterval(this.sampleTimer);
    clearInterval(this.diskTimer);
    clearTimeout(this.listTimer);
  }

  get(): PcStats {
    return this.stats;
  }

  private sample(): void {
    const now = this.readers.now();
    this.update({
      cpu: this.meter(now, this.cpuHistory, () => this.cpuPercent(now)),
      ram: this.meter(now, this.ramHistory, this.readers.ramPercent),
    });
  }

  private meter(now: number, history: SlotHistory, read: () => number | null): PcMeter | null {
    let percent: number | null = null;
    try {
      percent = read();
    } catch (error) {
      logger.debug(`[PcStats] reading failed: ${error}`);
    }
    if (percent === null || !Number.isFinite(percent)) return null;
    history.add(now, percent);
    return { percent: whole(percent), alert: isAlert(percent), history: history.averages(now) };
  }

  private cpuPercent(now: number): number | null {
    const last = this.lastCpu;
    const current = { ...this.readers.cpuTimes(), at: now };
    this.lastCpu = current;
    if (!last || now < last.at || now - last.at > SAMPLE_GAP_MS) return null;
    const elapsed = current.total - last.total;
    return elapsed > 0 ? 100 * (1 - (current.idle - last.idle) / elapsed) : null;
  }

  private scheduleDiskList(delay: number): void {
    this.listTimer = setTimeout(() => void this.refreshDiskList(), delay);
  }

  private async refreshDiskList(): Promise<void> {
    let next = DISK_LIST_REFRESH_MS;
    try {
      this.diskNames = await this.readers.listDisks();
    } catch (error) {
      next = DISK_LIST_RETRY_MS;
      logger.warn(`[PcStats] could not list the fixed disks: ${error}`);
    }
    if (!this.running) return;
    this.scheduleDiskList(next);
    await this.pollDisks();
  }

  private async pollDisks(): Promise<void> {
    if (this.pollingDisks) return;
    this.pollingDisks = true;
    try {
      const disks = await Promise.all(this.diskNames.map(name => this.readDisk(name)));
      if (this.running) this.update({ disks: disks.filter(disk => disk !== null) });
    } finally {
      this.pollingDisks = false;
    }
  }

  /** null when the disk fails, takes too long, or still has not answered an earlier read. */
  private async readDisk(name: string): Promise<PcDisk | null> {
    if (this.pendingDisks.has(name)) return null;
    this.pendingDisks.add(name);
    const read = this.readers.diskPercent(name)
      .catch(() => null)
      .finally(() => this.pendingDisks.delete(name));
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), DISK_TIMEOUT_MS); });
    const percent = await Promise.race([read, limit]);
    clearTimeout(timer);
    if (percent === null || !Number.isFinite(percent)) return null;
    return { name, percent: whole(percent), alert: isAlert(percent) };
  }

  private update(change: Partial<PcStats>): void {
    const next = { ...this.stats, ...change };
    if (JSON.stringify(next) === JSON.stringify(this.stats)) return;
    this.stats = next;
    this.emit('changed', next);
  }
}
