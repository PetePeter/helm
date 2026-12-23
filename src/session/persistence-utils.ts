import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { open, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { logger } from '../utils/logger.js';

/**
 * Write and flush to the device before returning. A rename that reaches the disk
 * ahead of the bytes it names is how a power cut turns "atomic" into a torn file.
 */
export function writeFileDurableSync(filePath: string, content: string | Buffer): void {
  const fd = openSync(filePath, 'w');
  try {
    if (typeof content === 'string') writeSync(fd, content, null, 'utf8');
    else writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** `backupPath` receives the file being replaced, so one older complete copy always exists. */
export function atomicWriteFileSync(
  filePath: string,
  content: string,
  opts?: { mode?: number; durable?: boolean; backupPath?: string },
): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    if (opts?.durable) writeFileDurableSync(tempPath, content);
    else writeFileSync(tempPath, content, { encoding: 'utf8', mode: opts?.mode });
    if (opts?.backupPath && existsSync(filePath)) {
      try {
        renameWithRetrySync(filePath, opts.backupPath);
      } catch (backupErr) {
        logger.warn(`Failed to keep a backup of ${filePath}: ${backupErr}`);
      }
    }
    renameWithRetrySync(tempPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch (cleanupErr) {
      logger.warn(`Failed to remove temp persistence file ${tempPath}: ${cleanupErr}`);
    }
    throw err;
  }
}

let tempCounter = 0;
/** Windows briefly refuses a rename while an indexer or scanner holds the target open. */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_RETRY_DELAYS_MS = [15, 30, 60, 120];

/** Block the thread for `ms` (startup and shutdown paths only; never on a hot path). */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** `rename`, retried when the target is briefly locked. `doRename` is a seam for tests. */
export async function renameWithRetry(
  from: string,
  to: string,
  doRename: (from: string, to: string) => Promise<void> = rename,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await doRename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (attempt >= RENAME_RETRY_DELAYS_MS.length || !RENAME_RETRY_CODES.has(code)) throw err;
      await new Promise(resolve => setTimeout(resolve, RENAME_RETRY_DELAYS_MS[attempt]));
    }
  }
}

/** The blocking twin, for the quit-time write that has no event loop to wait on. */
export function renameWithRetrySync(
  from: string,
  to: string,
  doRename: (from: string, to: string) => void = renameSync,
): void {
  for (let attempt = 0; ; attempt++) {
    try {
      doRename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (attempt >= RENAME_RETRY_DELAYS_MS.length || !RENAME_RETRY_CODES.has(code)) throw err;
      sleepSync(RENAME_RETRY_DELAYS_MS[attempt]);
    }
  }
}

/**
 * Async sibling of atomicWriteFileSync for write-behind stores: the bytes go to
 * a temp file and only a completed file is renamed over the real one, so a
 * crash or a failed write can leave a stray temp file but never a torn real
 * one. The directory must exist (callers create it once per artifact, not per
 * file). A failure removes its temp file and rethrows.
 */
export async function atomicWriteFile(filePath: string, content: string | Buffer, opts?: { durable?: boolean }): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${++tempCounter}.tmp`;
  try {
    if (opts?.durable) {
      const handle = await open(tempPath, 'w');
      try {
        await handle.writeFile(content);
        await handle.sync();
      } finally {
        await handle.close();
      }
    } else {
      await writeFile(tempPath, content);
    }
    await renameWithRetry(tempPath, filePath);
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function isAnyString(value: unknown): value is string {
  return typeof value === 'string';
}

export function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
