/**
 * The one folder the user chose for what may be deleted but cannot be. See docs/trash-folder.md.
 *
 * The user empties it without looking, so callers put in only what is known to be safe to delete.
 * Nothing here blocks the main process: every disk call is async, and a drive that does not answer
 * is given up on. When in doubt the item stays where it is.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readdir, realpath, rename, rm, statfs, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { logger } from '../utils/logger.js';
import { isPathInside } from '../utils/sandbox-path-guard.mjs';

const ANSWER_TIMEOUT_MS = 3_000;
/** Left free on the target after a copy. */
const SPARE_BYTES = 100 * 1024 * 1024;
/** Control characters, line separators and the marks that reorder text. */
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export interface TrashFolderDeps {
  /** The setting as saved; empty or absent means off. */
  getPath: () => string | undefined;
  /** Folders the trash folder may not touch: projects, worktree roots, Helm's own data. */
  protectedDirs: () => readonly string[];
  now?: () => Date;
  timeoutMs?: number;
  rename?: (from: string, to: string) => Promise<void>;
  realpath?: (path: string) => Promise<string>;
  freeBytes?: (dir: string) => Promise<number>;
  /** Runs between the copy and its check. */
  afterCopy?: (copy: string) => Promise<void>;
}

export type TrashMove =
  | { to: string }
  /** Off, or the folder cannot be used now: do what Helm does without one. */
  | { unusable: string }
  /** On another drive, and the caller asked for no copy. */
  | { otherDrive: true }
  /** The item is where it was. */
  | { failed: string }
  /** It holds a file that is new or different since it was approved. The item is where it was. */
  | { changed: string };

/** The files an item held when it was found safe to delete: path to size and time. */
export type TrashApproval = ReadonlyMap<string, string>;

interface Entry { rel: string; dir: boolean; size: number; mtimeMs: number }

/** The path as an AI session may read it: one line that cannot leave its quotes. Null when off. */
export function trashPathForPrompt(path: string | undefined): string | null {
  return path?.replace(UNSAFE_CHARS, '').replace(/"/g, '').trim() || null;
}

export class TrashFolder {
  constructor(private readonly deps: TrashFolderDeps) {}

  /** The chosen folder as text for AI sessions. Reads no disk. */
  promptPath(): string | null {
    return trashPathForPrompt(this.deps.getPath());
  }

  /** Check a folder, making it when missing. Returns its normal spelling; throws the reason it cannot be used. */
  async check(candidate: string): Promise<string> {
    const given = candidate.trim();
    if (!given) throw new Error('Choose a folder.');
    if (given.search(UNSAFE_CHARS) >= 0) throw new Error('The path has characters that are not allowed.');
    if (!isFullPath(given)) throw new Error('Choose a full path, with its drive.');
    const path = resolve(given);
    const { root } = parse(path);
    if (sameText(stripSlash(path), stripSlash(root))) throw new Error('A whole drive cannot be the trash folder. Choose a folder on it.');

    const real = await this.answered(this.realLocation(path));
    const others = await Promise.all(this.deps.protectedDirs().map(async dir => ({
      dir,
      // A project on a drive that is offline is still compared as it is written.
      spellings: [resolve(dir), await this.answered(this.realLocation(dir)).catch(() => resolve(dir))],
    })));
    for (const { dir, spellings } of others) {
      if (spellings.some(other => [path, real].some(mine => isPathInside(other, mine) || isPathInside(mine, other)))) {
        throw new Error(`The trash folder cannot be in, or contain, a project, its worktrees or Helm's own data: ${dir}`);
      }
    }

    await this.answered(mkdir(path, { recursive: true }));
    if (!(await this.answered(lstat(path))).isDirectory()) throw new Error('The trash folder must be a real folder, not a file or a link.');
    const probe = join(path, `.helm-check-${randomUUID()}`);
    await this.answered(writeFile(probe, '', { flag: 'wx' }));
    await this.answered(unlink(probe));
    return path;
  }

  /**
   * Note what an item holds, for a move that may come much later. Call it before the check that finds the
   * item safe to delete, so a file written during that check counts as new. Null when off or not readable.
   */
  async approve(item: string): Promise<TrashApproval | null> {
    if (!this.deps.getPath()?.trim()) return null;
    try {
      await assertRealFolder(item);
      return new Map(filesOf(await listTree(item)));
    } catch (error) {
      logger.warn(`[Trash] Could not note what ${item} holds: ${messageOf(error)}`);
      return null;
    }
  }

  /**
   * Move a folder that may be deleted into the trash folder, as `<label>-<date>-<id>`. Never overwrites, never
   * rejects. `copy: false` stops short of the copy another drive needs. With `approved`, nothing moves when
   * a file is new or changed since then. Links in the item are removed themselves; what they point to is
   * never read or touched. An item that is itself a link or a mounted volume is refused.
   */
  async move(item: string, label: string, options: { copy?: boolean; approved?: TrashApproval } = {}): Promise<TrashMove> {
    const chosen = this.deps.getPath()?.trim();
    if (!chosen) return { unusable: 'no trash folder is set' };
    let folder: string;
    try {
      folder = await this.check(chosen);
      if (isPathInside(item, folder) || isPathInside(folder, item)) throw new Error('the item and the trash folder overlap');
    } catch (error) {
      logger.warn(`[Trash] The trash folder cannot be used now: ${messageOf(error)}`);
      return { unusable: messageOf(error) };
    }

    try {
      await assertRealFolder(item);
      const { approved } = options;
      const changed = approved && filesOf(await listTree(item)).find(([rel, state]) => approved.get(rel) !== state);
      if (changed) return { changed: changed[0] };
    } catch (error) {
      return { failed: messageOf(error) };
    }

    const to = join(folder, this.nameFor(label));
    try {
      await this.rename(item, to);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') return { failed: messageOf(error) };
      if (options.copy === false) return { otherDrive: true };
      const problem = await this.copyOver(item, to);
      if (problem) {
        logger.warn(`[Trash] ${item} stays where it is: ${problem}`);
        return { failed: problem };
      }
      logger.info(`[Trash] Moved ${item} -> ${to} (another drive)`);
      return { to };
    }
    await unlinkLinks(to).catch(error => logger.warn(`[Trash] Could not remove every link in ${to}: ${messageOf(error)}`));
    logger.info(`[Trash] Moved ${item} -> ${to}`);
    return { to };
  }

  private nameFor(label: string): string {
    const clean = label.replace(UNSAFE_CHARS, '').replace(/[<>:"/\\|?*]/g, '_').slice(0, 80).replace(/^[.\s]+|[.\s]+$/g, '') || 'item';
    const stamp = (this.deps.now?.() ?? new Date()).toISOString().replace(/[:.]/g, '-');
    return `${clean}-${stamp}-${randomUUID().slice(0, 8)}`;
  }

  /** Returns why the item was not moved, or null. Until the copy is checked the source is not touched. */
  private async copyOver(item: string, to: string): Promise<string | null> {
    // Windows refuses this while anything in the item is open: then nothing is copied at all.
    const aside = `${item}.moving-${randomUUID().slice(0, 8)}`;
    try {
      await this.rename(item, aside);
    } catch (error) {
      return `it is in use: ${messageOf(error)}`;
    }
    for (let tries = 1; ; tries++) {
      try {
        await this.rename(aside, item);
        break;
      } catch (error) {
        // A virus scanner can hold it for a moment.
        if (tries === 10) return `it is now at ${aside} and could not get its name back: ${messageOf(error)}`;
        await delay(100);
      }
    }

    const partial = `${to}.partial`;
    let made = false;
    try {
      const before = await listTree(item);
      const needed = before.reduce((sum, entry) => sum + entry.size, 0);
      const free = await this.answered((this.deps.freeBytes ?? freeBytes)(dirname(to)));
      if (free < needed + SPARE_BYTES) return `not enough free space for the copy (${needed} bytes needed, ${free} free)`;

      await mkdir(partial);
      made = true;
      const hashes = new Map<string, string>();
      for (const entry of before) {
        if (entry.dir) await mkdir(join(partial, entry.rel));
        else hashes.set(entry.rel, await copyFile(join(item, entry.rel), join(partial, entry.rel)));
      }
      await this.deps.afterCopy?.(partial);

      const shape = (entries: Entry[]) => entries.map(entry => `${entry.dir ? 'd' : entry.size} ${entry.rel}`).join('\n');
      const copied = await listTree(partial);
      if (shape(copied) !== shape(before)) throw new Error('the copy is not complete');
      for (const [rel, hash] of hashes) {
        if (await hashFile(join(partial, rel)) !== hash) throw new Error(`the copy of ${rel} is damaged`);
      }
      const after = await listTree(item);
      const times = (entries: Entry[]) => entries.map(entry => entry.mtimeMs).join();
      if (shape(after) !== shape(before) || times(after) !== times(before)) throw new Error('it changed during the copy');
      await this.rename(partial, to);
    } catch (error) {
      if (made) await rm(partial, { recursive: true, force: true }).catch(() => undefined);
      return messageOf(error);
    }
    // The copy is whole from here on, so it stays even if part of the source does.
    await removeTree(item).catch(error => logger.warn(`[Trash] ${to} is a full copy, but ${item} is not fully deleted: ${messageOf(error)}`));
    return null;
  }

  private rename(from: string, to: string): Promise<void> {
    return (this.deps.rename ?? rename)(from, to);
  }

  /** Links followed on the part that exists, the rest as written. */
  private async realLocation(path: string): Promise<string> {
    const tail: string[] = [];
    for (let current = resolve(path); ; current = dirname(current)) {
      try {
        return join(await (this.deps.realpath ?? realpath)(current), ...tail);
      } catch {
        if (dirname(current) === current) return resolve(path);
        tail.unshift(basename(current));
      }
    }
  }

  private answered<T>(work: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('the drive does not answer')), this.deps.timeoutMs ?? ANSWER_TIMEOUT_MS);
    });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
  }
}

/** Windows also calls `\x` absolute, which follows the current drive. `\\?\` and `\\.\` would dodge the comparisons. */
function isFullPath(path: string): boolean {
  if (process.platform !== 'win32') return isAbsolute(path);
  return /^[a-z]:[\\/]/i.test(path) || /^[\\/]{2}[^\\/?.][^\\/]*[\\/]+[^\\/]+/.test(path);
}

const stripSlash = (path: string) => path.replace(/[\\/]+$/, '');
const sameText = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function freeBytes(dir: string): Promise<number> {
  const { bavail, bsize } = await statfs(dir);
  return bavail * bsize;
}

/** Node reports a mounted volume as a plain folder; only its real path gives it away. */
async function leadsAway(dir: string): Promise<boolean> {
  const parent = await realpath(dirname(dir));
  return !sameText(await realpath(dir), join(parent, basename(dir)));
}

/** Reading a link or a mounted volume shows what it points to, so an item must pass this before any walk. */
async function assertRealFolder(item: string): Promise<void> {
  if (!(await lstat(item)).isDirectory()) throw new Error('it is a link or a file, not a folder');
  if (await leadsAway(item)) throw new Error('it leads to another place');
}

const filesOf = (entries: Entry[]) => entries.filter(entry => !entry.dir).map(entry => [entry.rel, `${entry.size} ${entry.mtimeMs}`] as const);

/** Every folder and file below `root`, parents first. Links are left out. Throws when a folder leads to another volume. */
async function listTree(root: string, rel = ''): Promise<Entry[]> {
  const entries: Entry[] = [];
  const children = await readdir(join(root, rel), { withFileTypes: true });
  children.sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const child of children) {
    const childRel = join(rel, child.name);
    const path = join(root, childRel);
    if (child.isDirectory()) {
      if (await leadsAway(path)) throw new Error(`${childRel} leads out of the folder`);
      entries.push({ rel: childRel, dir: true, size: 0, mtimeMs: 0 }, ...await listTree(root, childRel));
    } else if (child.isFile()) {
      const info = await lstat(path);
      entries.push({ rel: childRel, dir: false, size: info.size, mtimeMs: info.mtimeMs });
    } else if (!child.isSymbolicLink()) {
      throw new Error(`${childRel} is not a file or folder`);
    }
  }
  return entries;
}

async function unlinkLinks(dir: string): Promise<void> {
  for (const child of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, child.name);
    if (child.isSymbolicLink()) await unlink(path);
    else if (child.isDirectory() && !(await leadsAway(path))) await unlinkLinks(path);
  }
}

/** rm removes links themselves, never what they point to; listTree has already refused mounted volumes. */
async function removeTree(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

/** Copy one file; returns the hash of what was read. */
async function copyFile(from: string, to: string): Promise<string> {
  const hash = createHash('sha256');
  const tap = new Transform({ transform(chunk, _encoding, done) { hash.update(chunk); done(null, chunk); } });
  await pipeline(createReadStream(from), tap, createWriteStream(to, { flags: 'wx' }));
  return hash.digest('hex');
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}
