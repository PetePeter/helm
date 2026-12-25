/**
 * Session temp folders: the one owner of where a session's scratch files live.
 * See docs/session-temp-folder.md.
 */
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getUserDataDir } from '../utils/app-paths.js';
import { logger } from '../utils/logger.js';

/** Short on purpose: tools build long paths below it. */
const ROOT_NAME = 'stmp';
/** One plain path segment: no separators, dots, colons or spaces. */
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
/** Names Windows gives to devices, never to a folder. */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

/** Folders this run gave to a session that has not closed since. One is made before its process or session row exists. */
const inUse = new Set<string>();

/** Says whose a chosen root is. A dot name, so it is never a session's folder. */
export const OWNER_FILE = '.owner.json';

export interface RootOwner {
  /** The Helm that made it, see SessionTempState. */
  owner: string;
  /** The copy it was made by. */
  copy: string;
}

/** What this start decided (session-temp-move.ts); null is the root in the app-data folder. */
let selected: { root: string; owner: string } | { unusable: string } | null = null;

export function selectSessionTempRoot(choice: typeof selected): void {
  selected = choice;
}

/** Why this run has no root, or null. Session folders are then neither made nor deleted. */
export function sessionTempRootProblem(): string | null {
  try {
    getSessionTempRoot();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Null when the file is missing or not Helm's. */
export function parseRootOwner(text: string): RootOwner | null {
  try {
    const { owner, copy } = JSON.parse(text) as Partial<RootOwner>;
    return typeof owner === 'string' && typeof copy === 'string' ? { owner, copy } : null;
  } catch {
    return null;
  }
}

/**
 * Holds session temp folders, plus Helm's own dot files for cleaning them up. Follows the sandbox, like every app-data path.
 * Throws when it cannot be used now. A chosen root is looked at every time: its drive can be gone, or be another disk.
 */
export function getSessionTempRoot(): string {
  if (!selected) return defaultSessionTempRoot();
  if ('unusable' in selected) throw new Error(selected.unusable);
  const { root, owner } = selected;
  let found: RootOwner | null = null;
  try {
    if (isRealFolder(root)) found = parseRootOwner(readFileSync(join(root, OWNER_FILE), 'utf8'));
  } catch {
    // Said below.
  }
  if (found?.owner !== owner) throw new Error(`${root} is not there, or is not the folder this Helm made`);
  return root;
}

/**
 * The root in the app-data folder. It also holds the files of running Helms, wherever the sessions' folders are.
 * Throws when the app-data path is not absolute: the root would then follow the working directory, into a repo for instance.
 */
export function defaultSessionTempRoot(): string {
  const root = join(getUserDataDir(), ROOT_NAME);
  if (resolve(root) !== root) throw new Error('the app-data folder is not an absolute path');
  return root;
}

/** The session's folder, whether or not it exists; null for an id that is no safe folder name. Throws like the root. */
export function sessionTempPath(sessionId: string): string | null {
  return isSessionFolderName(sessionId) ? join(getSessionTempRoot(), sessionId) : null;
}

export function isSessionFolderName(name: string): boolean {
  return SAFE_SESSION_ID.test(name) && !WINDOWS_DEVICE.test(name);
}

/** Create the session's folder, or keep the one it has. Null (logged) when it cannot have one; never throws. */
export function ensureSessionTempDir(sessionId: string): string | null {
  try {
    const dir = sessionTempPath(sessionId);
    if (!dir) throw new Error('the session id is not a safe folder name');
    // Root first: creating both at once would follow a link at the root and make the folder outside Helm.
    ensureSessionTempRoot();
    inUse.add(sessionId.toLowerCase());
    makeRealFolder(dir);
    return dir;
  } catch (error) {
    logger.warn(`[SessionTemp] No temp folder for session ${sessionId}: ${error}`);
    return null;
  }
}

/** The session's folder when it is really there now, else null. Creates nothing and never throws. */
export function findSessionTempDir(sessionId: string): string | null {
  try {
    const dir = sessionTempPath(sessionId);
    return dir && isRealFolder(getSessionTempRoot()) && isRealFolder(dir) ? dir : null;
  } catch {
    return null;
  }
}

/** Create the root when missing. Throws when a link is in its place. */
export function ensureSessionTempRoot(root = getSessionTempRoot()): string {
  makeRealFolder(root);
  return root;
}

/** The session closed, or never started: its folder may be deleted once nothing else needs it. */
export function releaseSessionTempDir(sessionId: string): void {
  inUse.delete(sessionId.toLowerCase());
}

/** Whether this run gave the folder to a session that is starting or running. */
export function isSessionTempDirInUse(sessionId: string): boolean {
  return inUse.has(sessionId.toLowerCase());
}

/** A link would send the session's files, and a later clean-up, somewhere else. */
function makeRealFolder(path: string): void {
  mkdirSync(path, { recursive: true });
  if (!isRealFolder(path)) throw new Error(`${path} is a link`);
}

function isRealFolder(path: string): boolean {
  return lstatSync(path).isDirectory();
}

/** The variables that send a session's tools to `dir`. */
export function sessionTempEnv(dir: string): Record<string, string> {
  return { TEMP: dir, TMP: dir, TMPDIR: dir, HELM_TMP: dir };
}
