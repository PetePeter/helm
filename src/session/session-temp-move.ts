/**
 * Picks the session temp root at start, and moves the folders when the user chose another place.
 * Runs before any session can start. See docs/session-temp-folder.md.
 *
 * The present root stays in use, untouched, until a checked copy of everything is in place and the
 * state file names it. That save is the switch; a crash before it changes nothing. When in doubt,
 * keep and report.
 */
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { APP_NAME, getUserDataDir } from '../utils/app-paths.js';
import { logger } from '../utils/logger.js';
import { isPathInside } from '../utils/sandbox-path-guard.mjs';
import {
  SPARE_BYTES, answeredWithin, assertRealFolder, checkFolder, copyEntries, freeBytes, listTree, messageOf, removeTree, sameText, treeState,
  type Entry,
} from './folder-tools.js';
import { renameWithRetry } from './persistence-utils.js';
import { OWNER_FILE, defaultSessionTempRoot, isSessionFolderName, parseRootOwner, selectSessionTempRoot, sessionTempRootProblem, type RootOwner } from './session-temp-dir.js';
import { KEEP_LIST, PROCESS_PREFIX, TRASH_NAME, addOwnHelmProcess, isOtherHelmRunning, readProfiles } from './session-temp-startup.js';
import { currentRootOf, readSessionTempState, saveSessionTempState, type OldRoot, type SessionTempState } from './session-temp-state.js';

export const SESSION_TEMP_LABEL = 'session temp folder';

export interface SessionTempStartOptions {
  profileIds: () => readonly string[];
  onProgress?: (doneBytes: number, totalBytes: number) => void;
  freeBytes?: (dir: string) => Promise<number>;
  realpath?: (path: string) => Promise<string>;
  /** Runs between the copy of a session's folder and its check. */
  afterCopy?: (copy: string) => Promise<void>;
}

/** Call once, before prepareSessionTempStartup. Never throws: without a root, sessions use the normal temp folder. */
export async function startSessionTempRoot(options: SessionTempStartOptions): Promise<void> {
  selectSessionTempRoot(null);
  try {
    // Before the state is read: a Helm that is moving the folders looks for this file right before it switches.
    addOwnHelmProcess();
  } catch (error) {
    logger.warn(`[SessionTemp] ${messageOf(error)}`);
  }
  let state: SessionTempState;
  try {
    state = readSessionTempState();
  } catch (error) {
    logger.error(`[SessionTemp] ${messageOf(error)}`);
    selectSessionTempRoot({ unusable: messageOf(error) });
    return;
  }

  let missing: string | null = null;
  if (state.current !== null) {
    missing = await whyNotOurs(state.current, state.owner);
    selectSessionTempRoot(missing ? { unusable: missing } : { root: state.current, owner: state.owner });
    if (missing) logger.error(`[SessionTemp] No session temp folders this run: ${missing}`);
  }
  if (!state.wanted && state.unfinished.length === 0) return;

  let alone = false;
  try {
    // Again, because without this file nothing may be moved.
    addOwnHelmProcess();
    assertNoOtherHelm();
    alone = true;
    await dropUnfinished();
    if (!state.wanted) return;
    if (missing && !state.withoutOld) throw new Error(missing);
    const root = await move(readSessionTempState(), missing !== null, options);
    selectSessionTempRoot({ root, owner: state.owner });
    logger.info(`[SessionTemp] The session temp folders are now in ${root}`);
  } catch (error) {
    logger.error(`[SessionTemp] The session temp folders were not moved: ${messageOf(error)}`);
    try {
      if (state.wanted) saveSessionTempState({ ...readSessionTempState(), problem: messageOf(error) });
      // A Helm that came later makes no copy while this one runs, so what is unfinished is this one's.
      if (alone) await dropUnfinished();
    } catch (failure) {
      logger.error(`[SessionTemp] ${messageOf(failure)}`);
    }
  }
}

function assertNoOtherHelm(): void {
  if (isOtherHelmRunning()) throw new Error('another Helm is running on the same data');
}

/**
 * Throws when `path` is in a root that a Helm made, or in the data folder of one, a sandbox for instance.
 * The root in a data folder has no owner file, so that folder is known by its name and its profiles.
 */
export async function refuseOtherHelm(path: string): Promise<void> {
  for (let dir = path; ; dir = dirname(dir)) {
    if (await readOwner(dir)) throw new Error(`This folder is in one that a Helm made for session files: ${dir}`);
    if (sameText(basename(dir), APP_NAME) && await exists(join(dir, 'profiles'))) throw new Error(`This folder is in the data of another Helm: ${dir}`);
    if (dirname(dir) === dir) return;
  }
}

/** Copy everything to a new root and make it the current one. Returns that root. */
async function move(state: SessionTempState, withoutOld: boolean, options: SessionTempStartOptions): Promise<string> {
  const from = currentRootOf(state);
  const folder = state.wanted!.folder === null
    ? getUserDataDir()
    : await checkFolder(state.wanted!.folder, { label: SESSION_TEMP_LABEL, localDrive: true, protectedDirs: [getUserDataDir()], refuse: refuseOtherHelm, realpath: options.realpath });

  const sources = new Map<string, Entry[]>();
  if (!withoutOld) {
    await assertRealFolder(from);
    for (const child of await readdir(from, { withFileTypes: true })) {
      if (!child.isDirectory() || !isSessionFolderName(child.name)) continue;
      await inFolder(child.name, async () => {
        await assertRealFolder(join(from, child.name));
        sources.set(child.name, await listTree(join(from, child.name), { links: true }));
      });
    }
  }
  const total = [...sources.values()].flat().reduce((sum, entry) => sum + entry.size, 0);
  const free = await answeredWithin((options.freeBytes ?? freeBytes)(folder));
  if (free < total + SPARE_BYTES) throw new Error(`not enough free space in ${folder} (${megabytes(total + SPARE_BYTES)} needed, ${megabytes(free)} free)`);

  const root = await freeName(folder);
  const copy = randomUUID();
  const partial = partialOf(root, copy);
  // Written down first, so a later start knows what a crash left.
  saveSessionTempState({ ...state, unfinished: [...state.unfinished, { root, copy }] });
  await mkdir(partial);
  await writeFile(join(partial, OWNER_FILE), JSON.stringify({ owner: state.owner, copy } satisfies RootOwner), { flag: 'wx' });
  if (!withoutOld) await copyKeepList(from, partial);

  let done = 0;
  const folders: OldRoot['folders'] = {};
  const linkTarget = await rebaser(from, root);
  for (const [name, entries] of sources) {
    await inFolder(name, async () => {
      await mkdir(join(partial, name));
      await copyEntries(join(from, name), join(partial, name), entries, {
        exact: true,
        linkTarget,
        afterCopy: options.afterCopy,
        onBytes: bytes => options.onProgress?.(done += bytes, total),
      });
    });
    folders[name] = fingerprint(entries);
  }
  if (!withoutOld) await checkKnownSessions(from, partial, options.profileIds());

  if (await exists(root)) throw new Error(`${root} appeared during the copy`);
  // One that started during the copy uses the old root.
  assertNoOtherHelm();
  await renameWithRetry(partial, root);
  const { wanted: _wanted, withoutOld: _withoutOld, problem: _problem, ...rest } = state;
  saveSessionTempState({ ...rest, current: root, old: [...state.old.filter(old => !sameText(old.root, root)), { root: from, folders }] });
  return root;
}

/** The bins are read again here: a session closed after the choice must be restorable from the new root. */
async function checkKnownSessions(from: string, to: string, profileIds: readonly string[]): Promise<void> {
  const copied = new Set((await readdir(to)).map(name => name.toLowerCase()));
  for (const id of readProfiles(profileIds).known) {
    if (!isSessionFolderName(id) || copied.has(id)) continue;
    const info = await lstat(join(from, id)).catch(() => null);
    if (info?.isDirectory()) throw new Error(`the folder of session ${id} was not copied`);
  }
}

async function copyKeepList(from: string, to: string): Promise<void> {
  let list: Buffer;
  try {
    list = await readFile(join(from, KEEP_LIST));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  await writeFile(join(to, KEEP_LIST), list, { flag: 'wx' });
}

/** A link into the old root must lead into the new one, or it breaks once the old folders are gone. */
async function rebaser(from: string, to: string): Promise<(target: string) => Promise<string>> {
  const realFrom = await realpath(from).catch(() => from);
  return async target => {
    if (isPathInside(from, target)) return join(to, relative(from, resolve(target)));
    const real = await realpath(target).catch(() => target);
    return isPathInside(realFrom, real) ? join(to, relative(realFrom, real)) : target;
  };
}

/** Never an existing name, not even of an empty folder: nothing is ever merged or overwritten. */
async function freeName(folder: string): Promise<string> {
  for (let n = 1; ; n++) {
    const root = join(folder, n === 1 ? 'stmp' : `stmp-${n}`);
    if (!(await exists(root))) return root;
  }
}

const partialOf = (root: string, copy: string) => `${root}.partial-${copy}`;

/** Remove copies that never came into use. Only what carries this Helm's id and the id of that very copy. */
async function dropUnfinished(): Promise<void> {
  for (const item of readSessionTempState().unfinished) {
    try {
      for (const path of [item.root, partialOf(item.root, item.copy)]) {
        if (!(await answeredWithin(exists(path)))) continue;
        const owner = await readOwner(path);
        const state = readSessionTempState();
        if (owner?.owner === state.owner && owner.copy === item.copy && path !== state.current) await removeOwned(path);
        // The crash came before the owner file. Fails when anything is in it.
        else if (path !== item.root) await rmdir(path);
      }
      if (!(await exists(dirname(item.root)))) continue; // the drive is away
      const state = readSessionTempState();
      saveSessionTempState({ ...state, unfinished: state.unfinished.filter(({ copy }) => copy !== item.copy) });
    } catch (error) {
      logger.warn(`[SessionTemp] Could not remove the unfinished copy at ${item.root}: ${messageOf(error)}`);
    }
  }
}

/**
 * Delete what was moved from its old place: only a folder that is still exactly as it was copied. The rest
 * stays and is shown in Settings. Call once Helm is up; it tries again at every start. Never rejects.
 */
export async function cleanOldSessionTempRoots(): Promise<void> {
  try {
    for (const old of readSessionTempState().old) {
      // With the new root away, the old files can be the only ones in reach.
      if (isOtherHelmRunning() || sessionTempRootProblem()) return;
      try {
        if (await cleanOldRoot(old)) {
          const state = readSessionTempState();
          saveSessionTempState({ ...state, old: state.old.filter(({ root }) => root !== old.root) });
        }
      } catch (error) {
        logger.warn(`[SessionTemp] Files stay in ${old.root}: ${messageOf(error)}`);
      }
    }
  } catch (error) {
    logger.warn(`[SessionTemp] No clean-up of old places: ${messageOf(error)}`);
  }
}

/** Whether nothing of the sessions is left there. */
async function cleanOldRoot({ root, folders }: OldRoot): Promise<boolean> {
  const { owner, current } = readSessionTempState();
  if (current !== null && sameText(current, root)) throw new Error('it is in use');
  if (!(await answeredWithin(exists(root)))) return exists(dirname(root)); // deleted by hand, unless its drive is away
  const isDefault = sameText(root, defaultSessionTempRoot());
  if (!isDefault) {
    // Nothing says whose an empty folder is, so it stays.
    if ((await readdir(root)).length === 0) return true;
    const problem = await whyNotOurs(root, owner);
    if (problem) throw new Error(problem);
  }
  await assertRealFolder(root);
  for (const name of await readdir(root)) {
    try {
      if (TRASH_NAME.test(name)) await removeChecked(join(root, name));
      else if (Object.hasOwn(folders, name)) await removeUnchanged(root, name, folders[name]);
    } catch (error) {
      logger.warn(`[SessionTemp] ${join(root, name)} stays: ${messageOf(error)}`);
    }
  }
  const left = (await readdir(root)).filter(name => name !== OWNER_FILE && name !== KEEP_LIST && !(isDefault && name.startsWith(PROCESS_PREFIX)));
  if (left.length > 0) return false;
  for (const name of [KEEP_LIST, ...(isDefault ? [] : [OWNER_FILE])]) {
    await unlink(join(root, name)).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  if (!isDefault) await rmdir(root);
  return true;
}

async function removeUnchanged(root: string, name: string, copiedAs: string): Promise<void> {
  const path = join(root, name);
  const isUnchanged = async (dir: string) => {
    await assertRealFolder(dir);
    return fingerprint(await listTree(dir, { links: true })) === copiedAs;
  };
  if (!(await isUnchanged(path))) throw new Error('it changed after it was copied');
  // Windows refuses this while anything in it is open. Looked at again, for a file written just before.
  const trash = join(root, `.trash-${randomUUID()}`);
  await rename(path, trash);
  if (!(await isUnchanged(trash).catch(() => false))) {
    await rename(trash, path);
    throw new Error('it changed after it was copied');
  }
  await removeTree(trash);
}

/** The owner file goes last: without it, what a crash leaves could not be told from the user's own. */
async function removeOwned(root: string): Promise<void> {
  await assertRealFolder(root);
  for (const name of await readdir(root)) if (name !== OWNER_FILE) await removeChecked(join(root, name));
  await unlink(join(root, OWNER_FILE));
  await rmdir(root);
}

/** The listing throws for a mounted volume, which removeTree would empty. */
async function removeChecked(path: string): Promise<void> {
  if (!(await lstat(path)).isDirectory()) return unlink(path);
  await assertRealFolder(path);
  await listTree(path);
  await removeTree(path);
}

/** Null when `root` is a real folder that this Helm made. */
async function whyNotOurs(root: string, owner: string): Promise<string | null> {
  try {
    return await answeredWithin((async () => {
      if (!(await lstat(root)).isDirectory()) return `${root} is a link or a file`;
      return (await readOwner(root))?.owner === owner ? null : `${root} was not made by this Helm; it can be another disk with the same drive letter`;
    })());
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ? `${root} cannot be reached` : `${root}: ${messageOf(error)}`;
  }
}

async function readOwner(root: string): Promise<RootOwner | null> {
  const text = await readFile(join(root, OWNER_FILE), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  return parseRootOwner(text);
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function inFolder(name: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    throw new Error(`the folder of session ${name} could not be copied: ${messageOf(error)}`);
  }
}

const fingerprint = (entries: readonly Entry[]) => createHash('sha256').update(treeState(entries)).digest('hex');
const megabytes = (bytes: number) => `${Math.ceil(bytes / 1024 / 1024)} MB`;
