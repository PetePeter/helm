/**
 * Checking a folder the user picks, and copying a folder without losing anything. Shared by the trash
 * folder (docs/trash-folder.md) and the session temp folder (docs/session-temp-folder.md).
 *
 * Nothing here blocks the main process: every disk call is async, and a drive that does not answer
 * is given up on.
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { copyFile as copyWithAttributes, lstat, mkdir, open, readdir, readlink, realpath, rm, stat, statfs, symlink, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isPathInside } from '../utils/sandbox-path-guard.mjs';

export const ANSWER_TIMEOUT_MS = 3_000;
/** Left free on the target after a copy. */
export const SPARE_BYTES = 100 * 1024 * 1024;
/** Control characters, line separators and the marks that reorder text. */
export const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export interface Entry {
  rel: string;
  dir: boolean;
  size: number;
  mtimeMs: number;
  /** Where a link points; only when the listing was asked for links. */
  link?: string;
}

export interface FolderCheckOptions {
  /** What the folder is for, in messages: "trash folder". */
  label: string;
  /** Folders it may not be in, nor contain. */
  protectedDirs: readonly string[];
  /** Refuse network drives, by address or by letter. */
  localDrive?: boolean;
  /** One more reason to refuse. Gets the path as given and its real path, before anything is made there. */
  refuse?: (path: string) => Promise<void>;
  timeoutMs?: number;
  realpath?: (path: string) => Promise<string>;
}

/** Check a folder, making it when missing. Returns its normal spelling; throws the reason it cannot be used. */
export async function checkFolder(candidate: string, options: FolderCheckOptions): Promise<string> {
  const { label } = options;
  const answered = <T>(work: Promise<T>) => answeredWithin(work, options.timeoutMs);
  const realOf = (path: string) => answered(realLocation(path, options.realpath));
  const given = candidate.trim();
  if (!given) throw new Error('Choose a folder.');
  if (given.search(UNSAFE_CHARS) >= 0) throw new Error('The path has characters that are not allowed.');
  if (!isFullPath(given)) throw new Error('Choose a full path, with its drive.');
  const path = resolve(given);
  const { root } = parse(path);
  if (sameText(stripSlash(path), stripSlash(root))) throw new Error(`A whole drive cannot be the ${label}. Choose a folder on it.`);

  // A letter with nothing behind it, and one that stands for a network share, both show here.
  const refuseNetwork = (place: string) => {
    if (options.localDrive && isNetworkPath(place)) {
      throw new Error(`The ${label} cannot be on a network drive: Helm would hang whenever the server is slow or away. Choose a folder on a drive in this PC.`);
    }
  };
  refuseNetwork(path);
  if (options.localDrive) {
    await answered((options.realpath ?? realpath)(root)).catch(error => {
      throw (error as NodeJS.ErrnoException).code ? new Error(`The drive ${stripSlash(root)} is not there.`) : error;
    });
  }
  const real = await realOf(path);
  refuseNetwork(real);
  const others = await Promise.all(options.protectedDirs.map(async dir => ({
    dir,
    // A project on a drive that is offline is still compared as it is written.
    spellings: [resolve(dir), await realOf(dir).catch(() => resolve(dir))],
  })));
  for (const { dir, spellings } of others) {
    if (spellings.some(other => [path, real].some(mine => isPathInside(other, mine) || isPathInside(mine, other)))) {
      throw new Error(`The ${label} cannot be in, or contain, a project, its worktrees or Helm's own data: ${dir}`);
    }
  }

  if (options.refuse) for (const place of new Set([path, real])) await answered(options.refuse(place));

  await answered(mkdir(path, { recursive: true }));
  if (!(await answered(lstat(path))).isDirectory()) throw new Error(`The ${label} must be a real folder, not a file or a link.`);
  const probe = join(path, `.helm-check-${randomUUID()}`);
  await answered(writeFile(probe, '', { flag: 'wx' }));
  await answered(unlink(probe));
  return path;
}

/** Links followed on the part that exists, the rest as written. */
export async function realLocation(path: string, resolveLinks: (path: string) => Promise<string> = realpath): Promise<string> {
  const tail: string[] = [];
  for (let current = resolve(path); ; current = dirname(current)) {
    try {
      return join(await resolveLinks(current), ...tail);
    } catch {
      if (dirname(current) === current) return resolve(path);
      tail.unshift(basename(current));
    }
  }
}

/** Gives up on a drive that does not answer. */
export function answeredWithin<T>(work: Promise<T>, timeoutMs = ANSWER_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('the drive does not answer')), timeoutMs);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Windows also calls `\x` absolute, which follows the current drive. `\\?\` and `\\.\` would dodge the comparisons. */
function isFullPath(path: string): boolean {
  if (process.platform !== 'win32') return isAbsolute(path);
  return /^[a-z]:[\\/]/i.test(path) || /^[\\/]{2}[^\\/?.][^\\/]*[\\/]+[^\\/]+/.test(path);
}

const isNetworkPath = (path: string) => process.platform === 'win32' && /^[\\/]{2}/.test(path);
const stripSlash = (path: string) => path.replace(/[\\/]+$/, '');
export const sameText = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
export const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function freeBytes(dir: string): Promise<number> {
  const { bavail, bsize } = await statfs(dir);
  return bavail * bsize;
}

/** Node reports a mounted volume as a plain folder; only its real path gives it away. */
export async function leadsAway(dir: string): Promise<boolean> {
  const parent = await realpath(dirname(dir));
  return !sameText(await realpath(dir), join(parent, basename(dir)));
}

/** Reading a link or a mounted volume shows what it points to, so an item must pass this before any walk. */
export async function assertRealFolder(item: string): Promise<void> {
  if (!(await lstat(item)).isDirectory()) throw new Error('it is a link or a file, not a folder');
  if (await leadsAway(item)) throw new Error('it leads to another place');
}

/** Every folder and file below `root`, parents first; links only with `links`. Throws when a folder leads to another volume. */
export async function listTree(root: string, options: { links?: boolean } = {}, rel = ''): Promise<Entry[]> {
  const entries: Entry[] = [];
  const children = await readdir(join(root, rel), { withFileTypes: true });
  children.sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const child of children) {
    const childRel = join(rel, child.name);
    const path = join(root, childRel);
    if (child.isDirectory()) {
      if (await leadsAway(path)) throw new Error(`${childRel} leads out of the folder`);
      entries.push({ rel: childRel, dir: true, size: 0, mtimeMs: 0 }, ...await listTree(root, options, childRel));
    } else if (child.isFile()) {
      const info = await lstat(path);
      entries.push({ rel: childRel, dir: false, size: info.size, mtimeMs: info.mtimeMs });
    } else if (!child.isSymbolicLink()) {
      throw new Error(`${childRel} is not a file or folder`);
    } else if (options.links) {
      entries.push({ rel: childRel, dir: false, size: 0, mtimeMs: 0, link: await readlink(path) });
    }
  }
  return entries;
}

interface Link {
  path: string;
  target: string;
  toFile: boolean;
}

/**
 * Remove every link below `dir` (junctions, symlinks), each the link itself. Call it before anything else may
 * delete `dir`: `git worktree remove` and, in Electron, `rmSync` empty the folder a junction points to.
 * All links are found and read before the first is removed. Throws when one cannot be removed, with the others
 * back in place, or when a folder leads to another volume; the caller must then delete nothing.
 * Limit: a link made after this, while the caller deletes, is not seen. Close what works in `dir` first.
 */
export async function cutLinks(dir: string): Promise<void> {
  await cut(dir);
}

/**
 * Run `action` on `dir` without its links. When it fails they are put back, unless `restoreIf` says no:
 * for an action that can fail with half of `dir` gone. Any link that could not be put back is named in the error.
 */
export async function withoutLinks<T>(dir: string, action: (links: string[]) => Promise<T>, restoreIf: () => Promise<boolean> = async () => true): Promise<T> {
  const links = await cut(dir);
  try {
    return await action(links.map(link => link.path));
  } catch (error) {
    if (links.length && await restoreIf()) {
      const lost = await restore(links);
      if (lost && error instanceof Error) error.message += lost; // the same error: callers read its code
    }
    throw error;
  }
}

async function cut(dir: string): Promise<Link[]> {
  await assertRealFolder(dir);
  const links: Link[] = [];
  for (const path of await findLinks(dir)) links.push({ path, target: await readlink(path), toFile: await leadsToFile(path) });
  for (const [index, { path }] of links.entries()) {
    try {
      await unlink(path);
    } catch (error) {
      const lost = await restore(links.slice(0, index));
      throw new Error(`the link ${path} could not be removed, so nothing was deleted: ${messageOf(error)}${lost}`);
    }
  }
  return links;
}

/** Returns what to add to the error: the links that are gone for good, or nothing. Windows does not tell Node a junction from a symlink, so a folder symlink with a full path comes back as a junction. */
async function restore(links: Link[]): Promise<string> {
  const lost: string[] = [];
  for (const { path, target, toFile } of links) {
    try {
      await makeLink(toFile, target, path);
    } catch (error) {
      lost.push(`${path} -> ${target} (${messageOf(error)})`);
    }
  }
  return lost.length ? `; these links were removed and could not be put back: ${lost.join(', ')}` : '';
}

async function findLinks(dir: string): Promise<string[]> {
  const links: string[] = [];
  for (const child of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, child.name);
    // The listing calls every reparse point a link, also a mounted volume or a cloud folder; lstat tells them apart.
    const info = child.isSymbolicLink() ? await lstat(path) : child;
    if (info.isSymbolicLink()) links.push(path);
    else if (info.isDirectory()) {
      if (await leadsAway(path)) throw new Error(`${path} leads to another place and is not a link, so nothing was deleted`);
      links.push(...await findLinks(path));
    }
  }
  return links;
}

/** rm removes links themselves, never what they point to; listTree has already refused mounted volumes. */
export async function removeTree(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

export interface CopyOptions {
  /** Runs between the copy and its check. */
  afterCopy?: (copy: string) => Promise<void>;
  /** Keep times and attributes, which a plain copy of the content does not. */
  exact?: boolean;
  /** Where a link in the copy must point, given where the original points. */
  linkTarget?: (target: string) => Promise<string>;
  onBytes?: (bytes: number) => void;
}

/**
 * Copy what `entries` lists from `from` into the existing empty folder `to`, and check it. Throws when the copy
 * is not exact or the source changed meanwhile; the source is only read.
 */
export async function copyEntries(from: string, to: string, entries: readonly Entry[], options: CopyOptions = {}): Promise<void> {
  const links = entries.some(entry => entry.link !== undefined);
  const wanted: Entry[] = [];
  const hashes = new Map<string, string>();
  for (const entry of entries) {
    const [source, target] = [join(from, entry.rel), join(to, entry.rel)];
    if (entry.link !== undefined) {
      const link = await options.linkTarget?.(entry.link) ?? entry.link;
      await makeLink(await leadsToFile(source), link, target);
      wanted.push({ ...entry, link });
      continue;
    }
    wanted.push(entry);
    if (entry.dir) await mkdir(target);
    else hashes.set(entry.rel, await (options.exact ? copyFileExact : copyFile)(source, target));
    options.onBytes?.(entry.size);
  }
  await options.afterCopy?.(to);

  if (treeShape(await listTree(to, { links })) !== treeShape(wanted)) throw new Error('the copy is not complete');
  for (const [rel, hash] of hashes) {
    if (await hashFile(join(to, rel)) !== hash) throw new Error(`the copy of ${rel} is damaged`);
  }
  if (treeState(await listTree(from, { links })) !== treeState(entries)) throw new Error('it changed during the copy');
}

const treeShape = (list: readonly Entry[]) =>
  list.map(entry => `${entry.link !== undefined ? `-> ${stripSlash(entry.link)}` : entry.dir ? 'd' : entry.size} ${entry.rel}`).join('\n');

/** Differs as soon as anything in the folder was added, removed or written. */
export const treeState = (list: readonly Entry[]) => `${treeShape(list)}\n${list.map(entry => entry.mtimeMs).join()}`;

/** A junction needs no rights and can point at a folder that is gone. The other kinds can need them, and then this throws. */
async function makeLink(toFile: boolean, link: string, target: string): Promise<void> {
  const local = isAbsolute(link) && !isNetworkPath(link);
  await symlink(link, target, toFile ? 'file' : local ? 'junction' : 'dir');
}

const leadsToFile = (link: string): Promise<boolean> => stat(link).then(info => !info.isDirectory(), () => false);

/** Copy one file; returns the hash of what was read. */
async function copyFile(from: string, to: string): Promise<string> {
  const hash = createHash('sha256');
  const tap = new Transform({ transform(chunk, _encoding, done) { hash.update(chunk); done(null, chunk); } });
  await pipeline(createReadStream(from), tap, createWriteStream(to, { flags: 'wx' }));
  return hash.digest('hex');
}

async function copyFileExact(from: string, to: string): Promise<string> {
  await copyWithAttributes(from, to, constants.COPYFILE_EXCL);
  // The source may be deleted soon, so the copy must survive a power cut. A read-only file cannot be opened for this.
  const file = await open(to, 'r+').catch(() => null);
  try {
    await file?.sync();
  } finally {
    await file?.close();
  }
  return hashFile(from);
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}
