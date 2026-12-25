/**
 * What the start-up sweep of session temp folders may rely on, read before anything at start-up
 * can rewrite the files it comes from. When in doubt the answer is "sweep nothing".
 * See docs/session-temp-folder.md.
 */
import { lstatSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as YAML from 'yaml';
import { BUILTIN_SHELL_CLI_TYPE } from '../types/session.js';
import { getUserDataDir } from '../utils/app-paths.js';
import { logger } from '../utils/logger.js';
import { atomicWriteFileSync, isRecord, isString } from './persistence-utils.js';
import { getProfilePersistencePaths } from './persistence-paths.js';
import { loadRecycleBinState } from './recycle-bin-persistence.js';
import { loadSessionsWithStatus } from './session-persistence.js';
import { defaultSessionTempRoot, ensureSessionTempRoot, isSessionFolderName, sessionTempRootProblem } from './session-temp-dir.js';
import { isKeepAllDue, setKeepAllDue } from './session-temp-state.js';

/** Dot names: a session id cannot start with a dot, so these never clash with a session's folder. */
export const KEEP_LIST = '.keep.json';
export const PROCESS_PREFIX = '.helm-';
/** A folder already claimed for deletion. */
export const TRASH_NAME = /^\.trash-[0-9a-f-]{36}$/;

/** Whether this process has its file in the root, and so may remove it at exit. */
let hasOwnProcessFile = false;

type FileState = 'complete' | 'missing' | 'damaged';

export interface SessionTempStartup {
  /** Why this run must not sweep; null when it may. */
  blocked: string | null;
  /** Another Helm was using the same data before this one read its lists. */
  otherHelm: boolean;
  /** Config folders without a session list or bin. The sweep writes empty ones, after the sessions are restored. */
  missingFilesIn: readonly string[];
  /** Every registered profile and every folder under Helm/profiles. */
  profileIds: ReadonlySet<string>;
  /** Folders that existed before any session could start and that no profile's files name. */
  orphans: readonly string[];
  /** Claimed by an earlier run that did not finish. */
  trash: readonly string[];
}

/**
 * Call once, before default files are seeded and before any migration or session restore: each of
 * those can turn a missing or damaged file into a good-looking one. Never throws.
 */
export function prepareSessionTempStartup(registeredProfileIds: () => readonly string[]): SessionTempStartup {
  try {
    return prepare(registeredProfileIds());
  } catch (error) {
    return blockedBy(`the start-up check failed: ${error}`, isOtherHelmRunning());
  }
}

function prepare(registeredProfileIds: readonly string[]): SessionTempStartup {
  // First of all, so a second Helm that starts now sees this one.
  addOwnHelmProcess();
  const otherHelm = isOtherHelmRunning();
  const { profileIds, known, problems, missing, keepAll } = readProfiles(registeredProfileIds);
  const noRoot = sessionTempRootProblem();
  if (noRoot) {
    // The folders are out of reach, so the keep list is too. By the next start these files can look complete.
    if (keepAll) setKeepAllDue(true);
    return blockedBy(noRoot, otherHelm);
  }

  const root = ensureSessionTempRoot();
  const names = readdirSync(root);
  const folders = names.filter(isSessionFolderName);
  const keep = readKeepList(root);
  const keepAllDue = isKeepAllDue();
  if (keepAll || keepAllDue) {
    folders.forEach(name => keep.add(name.toLowerCase()));
    if (folders.length > 0) atomicWriteFileSync(join(root, KEEP_LIST), JSON.stringify({ version: 1, folders: [...keep] }), { durable: true });
    if (keepAllDue) setKeepAllDue(false);
  }
  const blocked = otherHelm ? 'another Helm is running' : problems.length > 0 ? problems.join('; ') : null;
  // Only reached once the folders are on the keep list: from the next start on, these files count as complete.
  if (blocked) return { ...blockedBy(blocked, otherHelm), profileIds, missingFilesIn: otherHelm ? [] : missing };
  return {
    blocked: null,
    otherHelm: false,
    missingFilesIn: [],
    profileIds,
    orphans: folders.filter(name => !known.has(name.toLowerCase()) && !keep.has(name.toLowerCase())),
    trash: names.filter(name => TRASH_NAME.test(name)),
  };
}

/** What the session lists and bins of all profiles name, in lower case, and what is wrong with those files. */
export function readProfiles(registeredProfileIds: readonly string[]): {
  profileIds: Set<string>; known: Set<string>; problems: string[]; missing: string[]; keepAll: boolean;
} {
  const profilesDir = join(getUserDataDir(), 'profiles');
  const profileIds = new Set([...listProfileFolders(profilesDir), ...registeredProfileIds]);
  const known = new Set<string>();
  const problems: string[] = [];
  const missing: string[] = [];
  let keepAll = false;
  for (const profileId of profileIds) {
    const configDir = join(profilesDir, profileId, 'config');
    const { sessionsFile, recycleBinFile } = getProfilePersistencePaths(configDir);
    const sessions = readSessionIds(sessionsFile, profileId);
    const bin = readBinSessionIds(recycleBinFile);
    for (const id of [...sessions.ids, ...bin.ids]) known.add(id.toLowerCase());
    if (sessions.state !== 'complete') problems.push(`profile ${profileId}: sessions ${sessions.state}`);
    if (bin.state !== 'complete') problems.push(`profile ${profileId}: recycle bin ${bin.state}`);
    // A bin that was never written is normal. Anything else may still be repaired from a backup.
    if (sessions.state !== 'complete' || bin.state === 'damaged') keepAll = true;
    if (sessions.state === 'missing' || bin.state === 'missing') missing.push(configDir);
  }
  return { profileIds, known, problems, missing, keepAll };
}

function blockedBy(reason: string, otherHelm: boolean): SessionTempStartup {
  logger.warn(`[SessionTemp] No start-up sweep this time: ${reason}`);
  return { blocked: reason, otherHelm, missingFilesIn: [], profileIds: new Set(), orphans: [], trash: [] };
}

function listProfileFolders(profilesDir: string): string[] {
  try {
    return readdirSync(profilesDir, { withFileTypes: true }).filter(entry => !entry.isFile()).map(entry => entry.name);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
}

/**
 * Give a profile that has none its empty session list and recycle bin. Never touches an existing file.
 * At start-up only after the restore: an empty list counts as loaded, and then every plan claim of a
 * session that is not in it is dropped.
 */
export function writeMissingSessionFiles(configDir: string): void {
  const { sessionsFile, recycleBinFile } = getProfilePersistencePaths(configDir);
  for (const [file, content] of [[sessionsFile, { sessions: [] }], [recycleBinFile, { entries: [], pendingPurges: [] }]] as const) {
    try {
      writeFileSync(file, YAML.stringify(content), { flag: 'wx' });
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') logger.warn(`[SessionTemp] Could not create ${file}: ${error}`);
    }
  }
}

/** An empty plain file with no second name (hard link). Anything else under such a name is not Helm's: it is never written to or removed. */
function isProcessFile(path: string): boolean {
  const info = lstatSync(path);
  return info.isFile() && info.size === 0 && info.nlink === 1;
}

/** Say that this Helm runs. Can be called again. */
export function addOwnHelmProcess(): void {
  const root = ensureSessionTempRoot(defaultSessionTempRoot());
  const path = join(root, `${PROCESS_PREFIX}${process.pid}`);
  if (!lstatSync(path, { throwIfNoEntry: false })) writeFileSync(path, '', { flag: 'wx' });
  // A crashed Helm with the same process id can have left one; it says the same, so it is taken over as it is.
  else if (!isProcessFile(path)) throw new Error(`${path} is not a process file`);
  hasOwnProcessFile = true;
}

/**
 * Whether another Helm uses this data. Its shells are in no file, so only it knows which folders are
 * in use. Drops the files of processes that are gone; anything unclear counts as running.
 */
export function isOtherHelmRunning(): boolean {
  try {
    const root = defaultSessionTempRoot();
    // A link leads to someone else's files, so nothing is read or removed there.
    if (!lstatSync(root).isDirectory()) return true;
    let running = false;
    for (const name of readdirSync(root)) {
      if (!name.startsWith(PROCESS_PREFIX) || name === `${PROCESS_PREFIX}${process.pid}`) continue;
      const pid = name.slice(PROCESS_PREFIX.length);
      if (/^[1-9]\d*$/.test(pid) && isProcessGone(Number(pid)) && isProcessFile(join(root, name))) unlinkSync(join(root, name));
      else running = true;
    }
    return running;
  } catch (error) {
    // No root, no other Helm and nothing to delete either.
    return errorCode(error) !== 'ENOENT';
  }
}

/** At exit. A crash leaves the file; the next start drops it. */
export function forgetOwnHelmProcess(): void {
  if (!hasOwnProcessFile) return;
  hasOwnProcessFile = false;
  try {
    const root = defaultSessionTempRoot();
    const path = join(root, `${PROCESS_PREFIX}${process.pid}`);
    if (lstatSync(root).isDirectory() && isProcessFile(path)) unlinkSync(path);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') logger.warn(`[SessionTemp] Could not remove this process's file: ${error}`);
  }
}

function isProcessGone(pid: number): boolean {
  try {
    process.kill(pid, 0); // signal 0 only asks whether it exists
    return false;
  } catch (error) {
    return errorCode(error) === 'ESRCH';
  }
}

/** Folder names in lower case. Throws when the list is there but not readable: it may name any folder. */
function readKeepList(root: string): Set<string> {
  const text = readIfPresent(join(root, KEEP_LIST));
  if (text === null) return new Set();
  const parsed = JSON.parse(text) as unknown;
  if (!isRecord(parsed) || !Array.isArray(parsed.folders) || !parsed.folders.every(isString)) {
    throw new Error(`${KEEP_LIST} is not a valid keep list`);
  }
  return new Set(parsed.folders.map(name => name.toLowerCase()));
}

/** `complete` only when the loader Helm itself uses keeps every row, so nothing drops out unseen. */
function readSessionIds(file: string, profileId: string): { state: FileState; ids: string[] } {
  return readRows(file, parsed => {
    if (!Array.isArray(parsed.sessions)) return null;
    const rows = parsed.sessions.filter(row => !(isRecord(row) && row.cliType === BUILTIN_SHELL_CLI_TYPE));
    const { sessions, loaded } = loadSessionsWithStatus(file, profileId);
    return { rows, kept: loaded ? sessions.length : -1 };
  });
}

function readBinSessionIds(file: string): { state: FileState; ids: string[] } {
  return readRows(file, parsed => {
    const waiting = parsed.pendingPurges ?? [];
    if (!Array.isArray(parsed.entries) || !Array.isArray(waiting)) return null;
    const state = loadRecycleBinState(file);
    return {
      rows: [...parsed.entries, ...waiting.map(job => (isRecord(job) ? job.entry : job))],
      kept: state.entries.length + state.pendingPurges.length,
      idKey: 'sessionId',
    };
  });
}

function readRows(
  file: string,
  read: (parsed: Record<string, unknown>) => { rows: unknown[]; kept: number; idKey?: string } | null,
): { state: FileState; ids: string[] } {
  try {
    const text = readIfPresent(file);
    if (text === null) return { state: 'missing', ids: [] };
    const parsed = YAML.parse(text) as unknown;
    const result = isRecord(parsed) ? read(parsed) : null;
    if (!result) return { state: 'damaged', ids: [] };
    const ids = result.rows.map(row => (isRecord(row) ? row[result.idKey ?? 'id'] : undefined)).filter(isString);
    const complete = ids.length === result.rows.length && result.kept === result.rows.length;
    return { state: complete ? 'complete' : 'damaged', ids };
  } catch (error) {
    logger.warn(`[SessionTemp] Could not read ${file}: ${error}`);
    return { state: 'damaged', ids: [] };
  }
}

function readIfPresent(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}
