/**
 * The one folder the user chose for what may be deleted but cannot be. See docs/trash-folder.md.
 *
 * The user empties it without looking, so callers put in only what is known to be safe to delete.
 * Nothing here blocks the main process: every disk call is async, and a drive that does not answer
 * is given up on. When in doubt the item stays where it is.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { logger } from '../utils/logger.js';
import { isPathInside } from '../utils/sandbox-path-guard.mjs';
import {
  SPARE_BYTES, UNSAFE_CHARS, answeredWithin, assertRealFolder, checkFolder, copyEntries, freeBytes, leadsAway, listTree, messageOf,
  removeTree, type Entry,
} from './folder-tools.js';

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
  check(candidate: string): Promise<string> {
    const { protectedDirs, timeoutMs, realpath } = this.deps;
    return checkFolder(candidate, { label: 'trash folder', protectedDirs: protectedDirs(), timeoutMs, realpath });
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
      const free = await answeredWithin((this.deps.freeBytes ?? freeBytes)(dirname(to)), this.deps.timeoutMs);
      if (free < needed + SPARE_BYTES) return `not enough free space for the copy (${needed} bytes needed, ${free} free)`;

      await mkdir(partial);
      made = true;
      await copyEntries(item, partial, before, { afterCopy: this.deps.afterCopy });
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
}

const filesOf = (entries: Entry[]) => entries.filter(entry => !entry.dir).map(entry => [entry.rel, `${entry.size} ${entry.mtimeMs}`] as const);

async function unlinkLinks(dir: string): Promise<void> {
  for (const child of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, child.name);
    if (child.isSymbolicLink()) await unlink(path);
    else if (child.isDirectory() && !(await leadsAway(path))) await unlinkLinks(path);
  }
}
