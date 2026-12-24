/**
 * Session temp folders: the one owner of where a session's scratch files live.
 * See docs/session-temp-folder.md.
 */
import { lstatSync, mkdirSync } from 'node:fs';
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

/**
 * Holds session temp folders, plus Helm's own dot files for cleaning them up. Follows the sandbox, like every app-data path.
 * Throws when the app-data path is not absolute: the root would then follow the working directory, into a repo for instance.
 */
export function getSessionTempRoot(): string {
  const root = join(getUserDataDir(), ROOT_NAME);
  if (resolve(root) !== root) throw new Error('the app-data folder is not an absolute path');
  return root;
}

/** The session's folder, whether or not it exists; null for an id that is no safe folder name. Throws like the root. */
export function sessionTempPath(sessionId: string): string | null {
  if (!SAFE_SESSION_ID.test(sessionId) || WINDOWS_DEVICE.test(sessionId)) return null;
  return join(getSessionTempRoot(), sessionId);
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
export function ensureSessionTempRoot(): string {
  const root = getSessionTempRoot();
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
