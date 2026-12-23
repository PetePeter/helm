/**
 * Session temp folders: the one owner of where a session's scratch files live.
 * See docs/session-temp-folder.md.
 */
import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { getUserDataDir } from '../utils/app-paths.js';
import { logger } from '../utils/logger.js';

/** Short on purpose: tools build long paths below it. */
const ROOT_NAME = 'stmp';
/** One plain path segment: no separators, dots, colons or spaces. */
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
/** Names Windows gives to devices, never to a folder. */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

/** Holds session temp folders and nothing else. Follows the sandbox, like every app-data path. */
export function getSessionTempRoot(): string {
  return join(getUserDataDir(), ROOT_NAME);
}

/** The session's folder, whether or not it exists; null for an id that is no safe folder name. */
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
    makeRealFolder(getSessionTempRoot());
    makeRealFolder(dir);
    return dir;
  } catch (error) {
    logger.warn(`[SessionTemp] No temp folder for session ${sessionId}: ${error}`);
    return null;
  }
}

/** A link would send the session's files, and a later clean-up, somewhere else. */
function makeRealFolder(path: string): void {
  mkdirSync(path, { recursive: true });
  if (!lstatSync(path).isDirectory()) throw new Error(`${path} is a link`);
}

/** The variables that send a session's tools to `dir`. */
export function sessionTempEnv(dir: string): Record<string, string> {
  return { TEMP: dir, TMP: dir, TMPDIR: dir, HELM_TMP: dir };
}
