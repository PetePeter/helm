import { ipcMain } from 'electron';
import type { ConfigLoader } from '../../config/loader.js';
import type { AutoMemorySettings, AutoMemoryState } from '../../types/auto-memory.js';
import { logger } from '../../utils/logger.js';

export function setupAutoMemoryHandlers(configLoader: ConfigLoader): void {
  const state = (): AutoMemoryState => ({
    success: true,
    settings: configLoader.getAutoMemoryConfig(),
  });

  ipcMain.handle('config:getAutoMemory', () => {
    try {
      return state();
    } catch (error) {
      logger.error(`[IPC] Failed to read auto memory settings: ${error}`);
      return { success: false, error: String(error) };
    }
  });

  ipcMain.handle('config:setAutoMemory', (_event, updates: Partial<AutoMemorySettings>) => {
    try {
      configLoader.setAutoMemoryConfig(updates && typeof updates === 'object' ? updates : {});
      return state();
    } catch (error) {
      logger.warn(`[IPC] Auto memory settings refused: ${error}`);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}
