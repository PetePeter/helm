/** Settings > Session temp folder (docs/session-temp-folder.md). Main shows the picker, so the renderer hands over no new path. */
import { ipcMain, shell } from 'electron';
import { lstat } from 'node:fs/promises';
import { answeredWithin, messageOf } from '../../session/folder-tools.js';
import { SessionTempSetting, type SessionTempSettingDeps } from '../../session/session-temp-setting.js';
import type { SessionTempFolderResult } from '../../types/session-temp-folder.js';
import { logger } from '../../utils/logger.js';
import { getMainProcessAdminGuard, type AdminGuard } from './admin-guard.js';
import { pickFolder } from './trash-folder-handlers.js';

export function setupSessionTempFolderHandlers(deps: SessionTempSettingDeps, providedAdminGuard?: AdminGuard): void {
  const setting = new SessionTempSetting(deps);
  const change = async (work: () => void | Promise<void>): Promise<SessionTempFolderResult> => {
    try {
      (providedAdminGuard ?? getMainProcessAdminGuard()).requireAdmin();
      await work();
      return { success: true, status: setting.status() };
    } catch (error) {
      logger.warn(`[IPC] Session temp folder not changed: ${error}`);
      return { success: false, status: setting.status(), error: messageOf(error) };
    }
  };

  ipcMain.handle('config:getSessionTempFolder', () => setting.status());

  ipcMain.handle('config:chooseSessionTempFolder', () => change(async () => {
    setting.assertBinsEmpty();
    const picked = await pickFolder('Choose where the session temp folders go');
    if (picked) await setting.choose(picked);
  }));

  ipcMain.handle('config:useDefaultSessionTempFolder', () => change(() => setting.choose(null)));
  ipcMain.handle('config:cancelSessionTempFolder', () => change(() => setting.cancel()));
  ipcMain.handle('config:continueWithoutOldSessionTemp', () => change(() => setting.continueWithoutOld()));

  ipcMain.handle('config:openSessionTempFolder', async (_event, oldRoot?: string) => {
    try {
      const path = setting.folderToOpen(oldRoot);
      // Never opens a file put in its place.
      const isFolder = await answeredWithin(lstat(path)).then(info => info.isDirectory(), () => false);
      const error = isFolder ? await shell.openPath(path) : `${path} is not there.`;
      return error ? { success: false, error } : { success: true };
    } catch (error) {
      return { success: false, error: messageOf(error) };
    }
  });
}
