/**
 * One name for a project file, whichever checkout it is opened in: its path from
 * the project root, with forward slashes.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { worktreeMainCheckout } from '../factory-git.js';

const HASH_MAX_BYTES = 1024 * 1024;

/** How paths compare: Windows ignores case. */
export function fileKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

function pathInside(dirs: readonly string[], file: string): string | null {
  const inside = dirs.map((dir) => relative(dir, file))
    .filter((path) => path !== '' && path.split(/[\\/]/)[0] !== '..' && !isAbsolute(path));
  // The deepest folder of the project wins.
  const shortest = inside.sort((a, b) => a.length - b.length)[0];
  return shortest === undefined ? null : shortest.replaceAll('\\', '/');
}

/** The checkout a file is in: the nearest folder above it with a `.git`. */
function checkoutOf(file: string): string | null {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

/** The file's path from the project root, or null when it is in no folder of the project. */
export function projectPathOf(file: string, projectDirs: readonly string[]): string | null {
  const absolute = resolve(file);
  // Looking around on a share that is not even the project's could hang the hook.
  if (absolute.startsWith('\\\\') && pathInside(projectDirs, absolute) === null) return null;
  const checkout = checkoutOf(absolute);
  const main = checkout && worktreeMainCheckout(checkout);
  // First the worktree: it may lie inside the main checkout.
  const inMain = main ? pathInside(projectDirs, join(main, relative(checkout, absolute))) : null;
  return inMain ?? pathInside(projectDirs, absolute);
}

/** Line endings differ between checkouts of the same file, so they do not count. */
function digest(content: Buffer): string {
  return createHash('sha256').update(content.toString('latin1').replaceAll('\r\n', '\n'), 'latin1').digest('hex');
}

const isHashable = (info: { isFile(): boolean; size: number }) => info.isFile() && info.size <= HASH_MAX_BYTES;

/** Undefined for a file that is missing, unreadable or too large. */
export async function hashFile(file: string): Promise<string | undefined> {
  try {
    return isHashable(await stat(file)) ? digest(await readFile(file)) : undefined;
  } catch {
    return undefined;
  }
}

/** The files of a note as they are in `root`; the ones that can not be hashed are left out. */
export function hashFilesIn(root: string, files: readonly string[]): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const file of files) {
    try {
      const path = join(root, file);
      if (isHashable(statSync(path))) hashes[file] = digest(readFileSync(path));
    } catch { /* no hash, so nobody is told that the file changed */ }
  }
  return hashes;
}
