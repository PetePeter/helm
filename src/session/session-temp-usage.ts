/**
 * How much space the session temp folders use. Only reads: session-temp-cleanup.ts is the one that deletes.
 * See docs/recycle-bin.md.
 */
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { SessionTempUsage } from '../types/recycle-bin.js';
import { getSessionTempRoot, isSessionTempDirInUse } from './session-temp-dir.js';
import { TRASH_NAME } from './session-temp-startup.js';

/** Half of Node's file threads, so Helm's own file work is never stuck behind a big folder. */
const PARALLEL_FILES = 2;

export interface SessionTempUsageRequest {
  /** Sessions in the bin. */
  binSessionIds: Iterable<string>;
  /** Sessions that left the bin and wait for their clean-up. */
  purgingSessionIds?: Iterable<string>;
}

/**
 * Links and junctions are not followed, and what cannot be read or is gone meanwhile counts as nothing.
 * Rejects only when the root itself cannot be read; a missing root is empty.
 */
export async function measureSessionTempUsage(request: SessionTempUsageRequest): Promise<SessionTempUsage> {
  // Folder names ignore case on Windows.
  const bin = lowerCased(request.binSessionIds);
  const purging = lowerCased(request.purgingSessionIds ?? []);
  const usage: SessionTempUsage = { totalBytes: 0, binBytes: 0, deletingBytes: 0 };
  const root = getSessionTempRoot();
  let realRoot: string;
  let names: string[];
  try {
    if (!(await lstat(root)).isDirectory()) throw new Error('the session temp root is not a real folder');
    realRoot = await realpath(root);
    // As in sizeOf: a volume mounted here looks like a plain folder.
    if (!samePath(realRoot, join(await realpath(dirname(root)), basename(root)))) {
      throw new Error('the session temp root leads somewhere else');
    }
    names = await readdir(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return usage;
    throw error;
  }
  for (const name of names) {
    const bytes = await sizeOf(join(realRoot, name));
    const id = name.toLowerCase();
    usage.totalBytes += bytes;
    if (TRASH_NAME.test(name)) usage.deletingBytes += bytes;
    // A restored session can still have an older row in the bin; emptying the bin leaves its folder alone.
    else if (isSessionTempDirInUse(name)) continue;
    else if (bin.has(id)) usage.binBytes += bytes;
    else if (purging.has(id)) usage.deletingBytes += bytes;
  }
  return usage;
}

/** `path` is below the root's real path, so a folder whose real path differs leads somewhere else. */
async function sizeOf(path: string): Promise<number> {
  let bytes = 0;
  const folders: string[] = [];
  const add = async (item: string): Promise<void> => {
    try {
      const info = await lstat(item);
      if (info.isDirectory()) folders.push(item);
      else if (info.isFile()) bytes += info.size;
    } catch {
      // Gone or not readable.
    }
  };
  await add(path);
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    try {
      // Node reports a mounted volume as a plain folder; only its real path gives it away.
      if (!samePath(await realpath(folder), folder)) continue;
      const names = await readdir(folder);
      for (let i = 0; i < names.length; i += PARALLEL_FILES) {
        await Promise.all(names.slice(i, i + PARALLEL_FILES).map(name => add(join(folder!, name))));
      }
    } catch {
      // Gone or not readable.
    }
  }
  return bytes;
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function lowerCased(ids: Iterable<string>): Set<string> {
  return new Set([...ids].map(id => id.toLowerCase()));
}
