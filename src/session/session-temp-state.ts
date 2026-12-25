/**
 * Where the session temp folders are and where they must go: <appData>/Helm/session-temp.json.
 * Not in settings.yaml: it is read before settings are, and a damaged file must not pass for "the default".
 * See docs/session-temp-folder.md.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { getUserDataDir } from '../utils/app-paths.js';
import { logger } from '../utils/logger.js';
import { atomicWriteFileSync, isRecord, isString } from './persistence-utils.js';
import { defaultSessionTempRoot } from './session-temp-dir.js';

export interface OldRoot {
  root: string;
  /** Folder name to the state it was copied in. A folder that is not here, or not in that state, is never deleted. */
  folders: Record<string, string>;
}

export interface SessionTempState {
  /** This Helm's id, also written into every root it makes. */
  owner: string;
  /** The root in use; null is the one in the app-data folder. */
  current: string | null;
  /** The folder to move to at the next start; null is the app-data folder. */
  wanted?: { folder: string | null };
  /** Go to `wanted` even when the present root is not there. */
  withoutOld?: boolean;
  /** Copies that were started and not taken into use: `root` or its partial folder may exist. */
  unfinished: Array<{ root: string; copy: string }>;
  old: OldRoot[];
  /** The next start that can reach the folders must put them all on the keep list. */
  keepAll?: boolean;
  /** Why the last start could not move. */
  problem?: string;
}

const stateFile = () => join(getUserDataDir(), 'session-temp.json');

/** Throws when the file is there and not whole: then nobody knows where the folders are. */
export function readSessionTempState(): SessionTempState {
  let text: string;
  try {
    text = readFileSync(stateFile(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { owner: randomUUID(), current: null, unfinished: [], old: [] };
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Said below.
  }
  if (!isState(parsed)) throw new Error(`${stateFile()} is damaged, so Helm does not know where the session temp folders are`);
  return parsed;
}

export function saveSessionTempState(state: SessionTempState): void {
  atomicWriteFileSync(stateFile(), JSON.stringify(state, null, 2), { durable: true });
}

/** Start over after damage. The damaged file is kept; every folder in the default root goes on the keep list. */
export function replaceDamagedSessionTempState(): void {
  renameSync(stateFile(), `${stateFile()}.damaged-${Date.now()}`);
  saveSessionTempState({ owner: randomUUID(), current: null, unfinished: [], old: [], keepAll: true });
}

export function isKeepAllDue(): boolean {
  return readSessionTempState().keepAll === true;
}

/** Never throws for a damaged file: starting over sets it anyway. */
export function setKeepAllDue(due: boolean): void {
  let state: SessionTempState;
  try {
    state = readSessionTempState();
  } catch (error) {
    logger.warn(`[SessionTemp] ${error}`);
    return;
  }
  if (due) state.keepAll = true;
  else delete state.keepAll;
  saveSessionTempState(state);
}

/** Every place that holds, held or will hold session temp folders outside app data. The trash folder keeps clear of them. */
export function sessionTempRoots(): string[] {
  try {
    const { current, wanted, old } = readSessionTempState();
    return [current, wanted?.folder ? join(wanted.folder, 'stmp') : null, ...old.map(({ root }) => root)].filter(root => root !== null);
  } catch {
    return [];
  }
}

export const currentRootOf = (state: SessionTempState) => state.current ?? defaultSessionTempRoot();

function isState(value: unknown): value is SessionTempState {
  if (!isRecord(value)) return false;
  const isPath = (path: unknown) => isString(path) && isAbsolute(path);
  const { owner, current, wanted, unfinished, old } = value;
  return isString(owner)
    && (current === null || isPath(current))
    && (wanted === undefined || (isRecord(wanted) && (wanted.folder === null || isPath(wanted.folder))))
    && Array.isArray(unfinished) && unfinished.every(item => isRecord(item) && isPath(item.root) && isString(item.copy))
    && Array.isArray(old) && old.every(item => isRecord(item) && isPath(item.root) && isRecord(item.folders) && Object.values(item.folders).every(isString))
    && (value.problem === undefined || typeof value.problem === 'string');
}
