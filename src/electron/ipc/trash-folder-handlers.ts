/**
 * Settings > Trash folder (docs/trash-folder.md). Main shows the picker itself, so the renderer
 * never hands over a path.
 */
import { BrowserWindow, dialog, ipcMain, shell, type OpenDialogOptions } from 'electron';
import type { ConfigLoader } from '../../config/loader.js';
import { quarantineRoot, worktreeRoot } from '../../session/factory-git.js';
import { TrashFolder } from '../../session/trash-folder.js';
import type { ProjectRecord } from '../../types/project.js';
import { getUserDataDir } from '../../utils/app-paths.js';
import { logger } from '../../utils/logger.js';
import { getMainProcessAdminGuard, type AdminGuard } from './admin-guard.js';

type TrashSettings = Pick<ConfigLoader, 'getTrashFolder' | 'setTrashFolder'>;

/** The machine's trash folder: it keeps clear of every profile's projects, their worktrees and Helm's own data. */
export function createTrashFolder(settings: TrashSettings, projects: () => readonly ProjectRecord[]): TrashFolder {
  return new TrashFolder({
    getPath: () => settings.getTrashFolder(),
    protectedDirs: () => [...new Set([
      getUserDataDir(),
      ...projects().flatMap(({ canonicalPath, alternatePaths }) =>
        [canonicalPath, ...(alternatePaths ?? []), worktreeRoot(canonicalPath), quarantineRoot(canonicalPath)]),
    ])],
  });
}

export function setupTrashFolderHandlers(settings: TrashSettings, trash: TrashFolder, providedAdminGuard?: AdminGuard): void {
  const requireAdmin = () => (providedAdminGuard ?? getMainProcessAdminGuard()).requireAdmin();
  const current = () => settings.getTrashFolder() ?? null;
  const change = async (work: () => Promise<void>) => {
    try {
      requireAdmin();
      await work();
      return { success: true, path: current() };
    } catch (error) {
      logger.warn(`[IPC] Trash folder not changed: ${error}`);
      return { success: false, path: current(), error: error instanceof Error ? error.message : String(error) };
    }
  };

  ipcMain.handle('config:getTrashFolder', current);

  ipcMain.handle('config:chooseTrashFolder', () => change(async () => {
    const window = BrowserWindow.getFocusedWindow();
    const options: OpenDialogOptions = { properties: ['openDirectory', 'createDirectory'], title: 'Choose the trash folder' };
    const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    if (picked.canceled || !picked.filePaths[0]) return;
    settings.setTrashFolder(await trash.check(picked.filePaths[0]));
  }));

  ipcMain.handle('config:clearTrashFolder', () => change(async () => settings.setTrashFolder(undefined)));

  ipcMain.handle('config:openTrashFolder', async () => {
    const path = settings.getTrashFolder();
    if (!path) return { success: false, error: 'No trash folder is set.' };
    try {
      // Checked first: it makes the folder again when it is gone, and never opens a file put in its place.
      const error = await shell.openPath(await trash.check(path));
      return error ? { success: false, error } : { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}
