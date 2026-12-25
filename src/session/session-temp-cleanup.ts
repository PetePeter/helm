/**
 * The only code that deletes session temp folders. See docs/session-temp-folder.md.
 *
 * Two parts. The claim checks everything and renames the folder in one synchronous step, so no
 * session can start in between; a session restored later gets a new folder. The renamed folder is
 * then removed in the background. When in doubt, nothing is deleted.
 */
import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, renameSync, type Stats } from 'node:fs';
import { lstat, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { logger } from '../utils/logger.js';
import type { TrashFolder } from './trash-folder.js';
import type { SessionManager } from './manager.js';
import type { RecycleBinManager } from './recycle-bin-manager.js';
import { getSessionTempRoot, isSessionTempDirInUse, sessionTempPath } from './session-temp-dir.js';
import { isOtherHelmRunning, writeMissingSessionFiles, type SessionTempStartup } from './session-temp-startup.js';

interface TempOwner {
  readonly userProfileId: string;
  readonly sessionManager: Pick<SessionManager, 'getAllSessions'>;
  readonly recycleBinManager: Pick<RecycleBinManager, 'retainsSession'>;
}

export interface SessionTempCleanupOptions {
  /** Every profile: a folder is safe to delete only when none of them needs it. */
  profiles: () => readonly TempOwner[];
  hasPty: (sessionId: string) => boolean;
  /** What was read at start-up; without it there is no sweep. */
  startup?: SessionTempStartup | null;
  retryDelaysMs?: readonly number[];
  /** Where a folder goes that is due and still cannot be deleted after the retries (docs/trash-folder.md). */
  trash?: Pick<TrashFolder, 'move'>;
}

type Claim = { trash: string } | 'nothing' | 'refused' | 'busy';

/** What Windows answers while a process still has something open. Such a process is never killed. */
const LOCKED = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY', 'EEXIST']);
const RETRY_DELAYS_MS = [500, 2_000, 10_000, 30_000];

export class SessionTempCleanup {
  private disposed = false;
  /** Still in use after all retries: session ids, and folders already renamed to trash. */
  private readonly lockedSessions = new Set<string>();
  private readonly lockedTrash = new Set<string>();
  private readonly waiting = new Map<ReturnType<typeof setTimeout>, () => void>();

  constructor(private readonly options: SessionTempCleanupOptions) {}

  /**
   * Delete the session's folder if nothing needs it any more. The first attempt runs before this
   * returns. Never rejects; what stays locked is left for retryLocked() and the next start-up sweep.
   */
  async remove(sessionId: string, finishedPurgeOf?: string): Promise<void> {
    try {
      let claim: Claim = 'busy';
      await this.withRetries(() => {
        claim = this.claim(sessionId, finishedPurgeOf);
        return claim !== 'busy';
      });
      if (typeof claim === 'object') await this.removeTrash((claim as { trash: string }).trash);
      else if (claim === 'busy') {
        this.lockedSessions.add(sessionId);
        logger.info(`[SessionTemp] ${sessionId} is still in use; left for a later try`);
      }
    } catch (error) {
      logger.warn(`[SessionTemp] Could not delete the folder of ${sessionId}: ${error}`);
    }
  }

  /** Try again what was locked, with every check made anew. Call now and then while Helm runs. Never rejects. */
  async retryLocked(): Promise<void> {
    if (this.disposed || this.lockedSessions.size + this.lockedTrash.size === 0 || isOtherHelmRunning()) return;
    const sessionIds = [...this.lockedSessions];
    const trash = [...this.lockedTrash];
    // What is still locked puts itself back.
    this.lockedSessions.clear();
    this.lockedTrash.clear();
    await Promise.all([
      ...sessionIds.map(id => this.remove(id)),
      ...trash.map(name => this.removeTrash(name).catch(error => logger.warn(`[SessionTemp] Could not delete ${name}: ${error}`))),
    ]);
  }

  /**
   * Delete the folders of sessions that ended without Helm seeing it: a crash, or a shell at a restart.
   * Call after the sessions are restored. A start that found files missing only writes them.
   */
  async sweep(): Promise<void> {
    const { startup } = this.options;
    startup?.missingFilesIn.forEach(writeMissingSessionFiles);
    if (!startup || startup.blocked) return;
    const loaded = new Set(this.options.profiles().map(profile => profile.userProfileId));
    if (loaded.size !== startup.profileIds.size || [...loaded].some(id => !startup.profileIds.has(id))) {
      logger.warn('[SessionTemp] No start-up sweep: the profile folders and the loaded profiles differ');
      return;
    }
    for (const name of startup.trash) {
      await nextTurn();
      if (this.disposed || isOtherHelmRunning()) return;
      await this.removeTrash(name).catch(error => logger.warn(`[SessionTemp] Could not delete ${name}: ${error}`));
    }
    for (const sessionId of startup.orphans) {
      await nextTurn();
      if (this.disposed) return;
      await this.remove(sessionId);
    }
  }

  /** Stop retrying. A removal under way finishes its current step; the next start does the rest. */
  dispose(): void {
    this.disposed = true;
    for (const [timer, wake] of this.waiting) {
      clearTimeout(timer);
      wake();
    }
    this.waiting.clear();
  }

  /** Synchronous on purpose: between the checks and the rename nothing else in Helm can run. */
  private claim(sessionId: string, finishedPurgeOf?: string): Claim {
    const path = sessionTempPath(sessionId);
    if (this.disposed || !path) return 'refused';
    const info = statOrNull(path);
    if (!info) return 'nothing';
    if (this.isNeeded(sessionId, finishedPurgeOf) || isOtherHelmRunning()) return 'refused';
    if (this.options.hasPty(sessionId)) return 'busy';

    const root = realRoot();
    if (!root) return 'refused';
    // A link is renamed and removed itself. A folder must really be where its name says.
    if (!info.isSymbolicLink() && !(info.isDirectory() && samePath(realpathSync.native(path), join(root, basename(path))))) {
      return 'refused';
    }
    const trash = `.trash-${randomUUID()}`;
    try {
      renameSync(path, join(getSessionTempRoot(), trash));
      return { trash };
    } catch (error) {
      if (isLocked(error)) return 'busy';
      throw error;
    }
  }

  private isNeeded(sessionId: string, finishedPurgeOf?: string): boolean {
    if (isSessionTempDirInUse(sessionId)) return true;
    const wanted = sessionId.toLowerCase();
    return this.options.profiles().some(({ sessionManager, recycleBinManager }) =>
      sessionManager.getAllSessions().some(session => session.id.toLowerCase() === wanted)
      || recycleBinManager.retainsSession(sessionId, finishedPurgeOf));
  }

  private async removeTrash(name: string): Promise<void> {
    let lastError: unknown;
    const done = await this.withRetries(async () => {
      const root = realRoot();
      if (!root) throw new Error('the session temp root is not a real folder');
      lastError = await this.removeTree(join(root, name));
      return lastError === undefined;
    });
    if (done) return;
    const root = this.disposed ? null : realRoot();
    if (root && this.options.trash && 'to' in await this.options.trash.move(join(root, name), 'session temp')) return;
    this.lockedTrash.add(name);
    logger.info(`[SessionTemp] ${name} is not fully deleted; left for a later try: ${lastError ?? 'Helm is closing'}`);
  }

  /** Remove `path`, whose parent is a checked real folder. Returns the first problem; one locked file does not stop the rest. */
  private async removeTree(path: string): Promise<unknown> {
    if (this.disposed) return new Error('Helm is closing');
    try {
      const info = await lstat(path);
      if (!info.isDirectory()) {
        await unlink(path); // a file, or a link itself: never what it points to
        return undefined;
      }
      // Node reports a mounted volume as a plain folder; only its real path gives it away.
      if (!samePath(await realpath(path), path)) return new Error(`${basename(path)} leads out of the folder`);
      let problem: unknown;
      for (const child of await readdir(path)) problem = (await this.removeTree(join(path, child))) ?? problem;
      if (problem === undefined) await rmdir(path);
      return problem;
    } catch (error) {
      return errorCode(error) === 'ENOENT' ? undefined : error;
    }
  }

  private async withRetries(attempt: () => boolean | Promise<boolean>): Promise<boolean> {
    // No await before the first attempt: see remove().
    const first = attempt();
    if (typeof first === 'boolean' ? first : await first) return true;
    for (const delay of this.options.retryDelaysMs ?? RETRY_DELAYS_MS) {
      await this.wait(delay);
      if (this.disposed) return false;
      if (await attempt()) return true;
    }
    return false;
  }

  private wait(ms: number): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.waiting.delete(timer);
        resolve();
      }, ms);
      timer.unref?.();
      this.waiting.set(timer, resolve);
    });
  }
}

/** The root's real path, or null when the root is missing or a link. */
function realRoot(): string | null {
  const root = getSessionTempRoot();
  return statOrNull(root)?.isDirectory() ? realpathSync.native(root) : null;
}

function statOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

function samePath(a: string, b: string): boolean {
  const same = (x: string, y: string) => (process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y);
  return same(dirname(a), dirname(b)) && same(basename(a), basename(b));
}

function isLocked(error: unknown): boolean {
  return LOCKED.has(errorCode(error) ?? '');
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}
