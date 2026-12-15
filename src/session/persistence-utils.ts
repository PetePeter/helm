import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { logger } from '../utils/logger.js';

export function atomicWriteFileSync(filePath: string, content: string, opts?: { mode?: number }): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tempPath, content, { encoding: 'utf8', mode: opts?.mode });
    renameSync(tempPath, filePath);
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

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (attempt >= RENAME_RETRY_DELAYS_MS.length || !RENAME_RETRY_CODES.has(code)) throw err;
      await new Promise(resolve => setTimeout(resolve, RENAME_RETRY_DELAYS_MS[attempt]));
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
export async function atomicWriteFile(filePath: string, content: string | Buffer): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${++tempCounter}.tmp`;
  try {
    await writeFile(tempPath, content);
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
