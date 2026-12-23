import { ipcMain } from 'electron';
import { PcStatsSampler } from '../../session/pc-stats-sampler.js';
import type { PcStats } from '../../types/pc-stats.js';
import type { WindowManager } from '../window-manager.js';

/** Start the app's one PC stats sampler and offer it to every window (docs/pc-stats.md). */
export function setupPcStatsHandlers(
  windowManager: Pick<WindowManager, 'getAllWindows'>,
): { get: () => PcStats; dispose: () => void } {
  const sampler = new PcStatsSampler();
  sampler.on('changed', stats => {
    for (const window of windowManager.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send('pc-stats:changed', stats);
    }
  });
  ipcMain.handle('pc-stats:get', () => sampler.get());
  sampler.start();
  return { get: () => sampler.get(), dispose: () => sampler.stop() };
}
