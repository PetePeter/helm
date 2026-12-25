/**
 * The user's choice of where the session temp folders live. Only writes the choice down:
 * session-temp-move.ts acts on it at the next start. See docs/session-temp-folder.md.
 */
import { dirname, resolve } from 'node:path';
import type { SessionTempFolderStatus } from '../types/session-temp-folder.js';
import { getUserDataDir } from '../utils/app-paths.js';
import { isPathInside } from '../utils/sandbox-path-guard.mjs';
import { answeredWithin, checkFolder, messageOf, realLocation, sameText } from './folder-tools.js';
import type { RecycleBinManager } from './recycle-bin-manager.js';
import { sessionTempRootProblem } from './session-temp-dir.js';
import { SESSION_TEMP_LABEL, refuseOtherHelm } from './session-temp-move.js';
import {
  currentRootOf, readSessionTempState, replaceDamagedSessionTempState, saveSessionTempState, sessionTempRoots, type SessionTempState,
} from './session-temp-state.js';

export interface SessionTempSettingDeps {
  /** The recycle bin of every profile. */
  bins: () => ReadonlyArray<Pick<RecycleBinManager, 'hasEntries' | 'pendingPurgeJobs'>>;
  /** Projects, worktrees, Helm's own data and the trash folder. */
  protectedDirs: () => readonly string[];
  realpath?: (path: string) => Promise<string>;
}

export class SessionTempSetting {
  constructor(private readonly deps: SessionTempSettingDeps) {}

  status(): SessionTempFolderStatus {
    const unavailable = sessionTempRootProblem();
    const state = readOrNull();
    // Damaged: nobody knows the place, and `unavailable` says so. After starting over it names the default.
    if (!state) return { path: 'Unknown', isDefault: false, unavailable: unavailable ?? 'The setting is damaged.', old: [] };
    const path = currentRootOf(state);
    const startedOver = unavailable !== null && state.current === null;
    const next = state.wanted ?? (startedOver ? { folder: null } : undefined);
    return {
      path: startedOver ? 'Unknown' : path,
      isDefault: !startedOver && sameText(dirname(path), getUserDataDir()),
      ...(unavailable ? { unavailable } : {}),
      ...(next ? { next: { path: next.folder ?? getUserDataDir(), isDefault: next.folder === null, withoutOld: state.withoutOld === true || startedOver } } : {}),
      ...(state.problem ? { problem: state.problem } : {}),
      old: state.old.map(({ root }) => root),
    };
  }

  /**
   * Throws while a bin holds anything: its sessions' files would have to move too. With the present folder
   * away a waiting purge cannot be what holds this up, because it could wait for ever.
   */
  assertBinsEmpty(): void {
    const bins = this.deps.bins();
    if (bins.some(bin => bin.hasEntries())) {
      throw new Error('Empty the recycle bin first, in every profile. Closed sessions that just expired leave it within an hour.');
    }
    if (sessionTempRootProblem() === null && bins.some(bin => bin.pendingPurgeJobs().length > 0)) {
      throw new Error('Helm is still cleaning up after closed sessions. Try again in a moment.');
    }
  }

  /** Null is the folder in Helm's app data. */
  async choose(folder: string | null): Promise<void> {
    this.assertBinsEmpty();
    readSessionTempState();
    const isPresent = (path: string | null) => sameText(path === null ? getUserDataDir() : resolve(path), dirname(currentRootOf(readSessionTempState())));
    if (isPresent(folder)) return this.cancel();
    // The folder around a root may be chosen again, a folder in it not.
    for (const root of folder === null ? [] : sessionTempRoots()) {
      const [place, picked] = await Promise.all([root, folder!].map(path => answeredWithin(realLocation(path, this.deps.realpath)).catch(() => resolve(path))));
      if (isPathInside(place, picked) || isPathInside(root, folder!)) throw new Error(`This folder is in one that Helm made for session files: ${root}`);
    }
    const checked = folder === null ? null : await checkFolder(folder, {
      label: SESSION_TEMP_LABEL,
      localDrive: true,
      protectedDirs: this.deps.protectedDirs(),
      refuse: refuseOtherHelm,
      realpath: this.deps.realpath,
    });
    // A session can have been closed while the drive answered.
    this.assertBinsEmpty();
    const { problem: _problem, ...state } = readSessionTempState();
    saveSessionTempState({ ...state, wanted: { folder: checked } });
  }

  cancel(): void {
    const { wanted: _wanted, withoutOld: _withoutOld, problem: _problem, ...state } = readSessionTempState();
    saveSessionTempState(state);
  }

  /** The present folder is gone for good: change anyway at the next start. Deletes nothing. */
  continueWithoutOld(): void {
    if (sessionTempRootProblem() === null) throw new Error('The present folder is there, so its files can be moved.');
    this.assertBinsEmpty();
    const state = readOrNull();
    if (!state) replaceDamagedSessionTempState();
    else if (state.current !== null) saveSessionTempState({ ...state, wanted: state.wanted ?? { folder: null }, withoutOld: true });
  }

  /** A folder Settings may open: the one in use, or an old one it shows. */
  folderToOpen(oldRoot?: string): string {
    if (oldRoot === undefined) {
      const problem = sessionTempRootProblem();
      if (problem) throw new Error(problem);
      return currentRootOf(readSessionTempState());
    }
    const known = readSessionTempState().old.find(({ root }) => root === oldRoot);
    if (!known) throw new Error('Helm does not know this folder.');
    return known.root;
  }
}

function readOrNull(): SessionTempState | null {
  try {
    return readSessionTempState();
  } catch (error) {
    if (!/damaged/.test(messageOf(error))) throw error;
    return null;
  }
}
