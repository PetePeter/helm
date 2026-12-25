/** Settings > Trash folder in the main process: real settings file and folders; only Electron is a fake. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  picked: [] as string[],
  opened: [] as string[],
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => electron.handlers.set(channel, handler) },
  BrowserWindow: { getFocusedWindow: () => null },
  dialog: { showOpenDialog: async () => ({ canceled: electron.picked.length === 0, filePaths: electron.picked }) },
  shell: { openPath: async (path: string) => { electron.opened.push(path); return ''; } },
}));
vi.mock('../src/utils/logger.js', () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { logger, default: logger };
});

import { ConfigLoader } from '../src/config/loader.js';
import { MainProcessAdminGuard } from '../src/electron/ipc/admin-guard.js';
import { createTrashFolder, setupTrashFolderHandlers } from '../src/electron/ipc/trash-folder-handlers.js';
import { worktreePathFor } from '../src/session/factory-git.js';
import { sanitizeSeededSettings } from '../src/utils/sandbox.js';
import type { ProjectRecord } from '../src/types/project.js';

let root: string;
let isAdmin: boolean;
let loader: ConfigLoader;
const call = (channel: string) => electron.handlers.get(channel)!() as Promise<any>;
const settingsFile = () => readFileSync(join(root, 'config', 'settings.yaml'), 'utf8');

function start(): void {
  loader = new ConfigLoader(join(root, 'config'));
  loader.load();
  const projects = [{ id: 'p', name: 'app', canonicalPath: join(root, 'code', 'app') } as ProjectRecord];
  setupTrashFolderHandlers(loader, createTrashFolder(loader, () => projects),
    new MainProcessAdminGuard({ isAdmin: () => isAdmin, getActiveProfileId: () => '1' }));
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'helm-trash-ipc-')));
  mkdirSync(join(root, 'config'));
  mkdirSync(join(root, 'code', 'app'), { recursive: true });
  writeFileSync(join(root, 'config', 'settings.yaml'), 'hapticFeedback: true\nonboardingCompleted: true\n');
  electron.picked = [];
  electron.opened = [];
  isAdmin = true;
  start();
});
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

describe('the trash folder setting', () => {
  it('is off at first, is kept over a restart once chosen, and can be turned off again', async () => {
    expect(await call('config:getTrashFolder')).toBeNull();
    const trash = join(root, 'trash');
    electron.picked = [trash];
    expect(await call('config:chooseTrashFolder')).toEqual({ success: true, path: trash });
    await vi.waitFor(() => expect(settingsFile()).toContain('trashFolder'));
    start();
    expect(await call('config:getTrashFolder')).toBe(trash);

    expect(await call('config:clearTrashFolder')).toEqual({ success: true, path: null });
    await vi.waitFor(() => expect(settingsFile()).not.toContain('trashFolder'));
  });

  it('keeps the old folder when the new one is refused or the picker is closed', async () => {
    const trash = join(root, 'trash');
    electron.picked = [trash];
    await call('config:chooseTrashFolder');
    for (const bad of [join(root, 'code', 'app', 'x'), worktreePathFor(join(root, 'code', 'app'), 'P-1')]) {
      electron.picked = [bad];
      expect(await call('config:chooseTrashFolder')).toEqual({ success: false, path: trash, error: expect.stringMatching(/project/) });
      expect(existsSync(bad)).toBe(false);
    }
    electron.picked = [];
    expect(await call('config:chooseTrashFolder')).toEqual({ success: true, path: trash });
  });

  it('can be read and opened by any profile but changed only by an admin', async () => {
    const trash = join(root, 'trash');
    electron.picked = [trash];
    await call('config:chooseTrashFolder');
    isAdmin = false;
    electron.picked = [join(root, 'other')];
    expect(await call('config:chooseTrashFolder')).toMatchObject({ success: false, path: trash });
    expect(await call('config:clearTrashFolder')).toMatchObject({ success: false, path: trash });
    expect(await call('config:openTrashFolder')).toEqual({ success: true });
    expect(electron.opened).toEqual([trash]);
  });

  it('never reaches a sandbox', () => {
    expect(sanitizeSeededSettings({ hapticFeedback: true, trashFolder: 'D:\\trash' })).not.toHaveProperty('trashFolder');
  });
});
