/** Settings > Session temp folder in the main process: real state file and folders; only Electron is a fake. */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  picked: [] as string[],
  pickerShown: 0,
  opened: [] as string[],
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => electron.handlers.set(channel, handler) },
  BrowserWindow: { getFocusedWindow: () => null },
  dialog: { showOpenDialog: async () => { electron.pickerShown++; return { canceled: electron.picked.length === 0, filePaths: electron.picked }; } },
  shell: { openPath: async (path: string) => { electron.opened.push(path); return ''; } },
}));

import { MainProcessAdminGuard } from '../src/electron/ipc/admin-guard.js';
import { setupSessionTempFolderHandlers } from '../src/electron/ipc/session-temp-folder-handlers.js';
import { ensureSessionTempRoot, selectSessionTempRoot } from '../src/session/session-temp-dir.js';
import { makeTempRootOutsideHelm } from './helpers/temp-root.js';

const APP_DATA_VARS = ['APPDATA', 'XDG_CONFIG_HOME', 'HOME'] as const;
let root: string;
let isAdmin: boolean;
let binHasEntries: boolean;
let savedEnv: Array<string | undefined>;
const call = (channel: string, ...args: unknown[]) => electron.handlers.get(`config:${channel}`)!({}, ...args) as Promise<any>;

beforeEach(() => {
  savedEnv = APP_DATA_VARS.map(name => process.env[name]);
  root = makeTempRootOutsideHelm('helm-stmp-ipc-');
  for (const name of APP_DATA_VARS) process.env[name] = root;
  mkdirSync(join(root, 'big'));
  selectSessionTempRoot(null);
  Object.assign(electron, { picked: [join(root, 'big')], pickerShown: 0, opened: [] });
  isAdmin = true;
  binHasEntries = false;
  setupSessionTempFolderHandlers(
    { bins: () => [{ hasEntries: () => binHasEntries, pendingPurgeJobs: () => [] }], protectedDirs: () => [join(root, 'code')] },
    new MainProcessAdminGuard({ isAdmin: () => isAdmin, getActiveProfileId: () => '1' }),
  );
});
afterEach(() => {
  APP_DATA_VARS.forEach((name, i) => {
    if (savedEnv[i] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[i];
  });
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('the session temp folder setting', () => {
  it('notes the picked folder for the next start, and a closed picker changes nothing', async () => {
    expect(await call('chooseSessionTempFolder')).toMatchObject({ success: true, status: { isDefault: true, next: { path: join(root, 'big') } } });
    electron.picked = [];
    expect(await call('chooseSessionTempFolder')).toMatchObject({ success: true, status: { next: { path: join(root, 'big') } } });
    expect((await call('cancelSessionTempFolder')).status.next).toBeUndefined();
  });

  it('says why before it shows the picker when a bin is not empty', async () => {
    binHasEntries = true;
    expect(await call('chooseSessionTempFolder')).toMatchObject({ success: false, error: expect.stringMatching(/recycle bin/) });
    expect(electron.pickerShown).toBe(0);
  });

  it('can be read and opened by any profile but changed only by an admin', async () => {
    isAdmin = false;
    for (const channel of ['chooseSessionTempFolder', 'useDefaultSessionTempFolder', 'cancelSessionTempFolder', 'continueWithoutOldSessionTemp']) {
      expect((await call(channel)).success).toBe(false);
    }
    expect(electron.pickerShown).toBe(0);
    expect((await call('openSessionTempFolder')).success).toBe(false);
    const stmp = ensureSessionTempRoot();
    expect(await call('openSessionTempFolder')).toEqual({ success: true });
    expect(await call('openSessionTempFolder', join(root, 'big'))).toMatchObject({ success: false });
    expect(electron.opened).toEqual([stmp]);
    expect(existsSync(join(root, 'Helm', 'session-temp.json'))).toBe(false);
  });
});
