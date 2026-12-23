import { ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { logger } from '../../utils/logger.js';
import { PushHeartbeat } from '../push-heartbeat.js';
import type { WindowManager } from '../window-manager.js';
import type { PushStatus } from '../../types/push-heartbeat.js';

/** Wire the push heartbeat to the main window; returns the cleanup. */
export function setupPushHeartbeatHandlers(windowManager: Pick<WindowManager, 'getMainWindow'>): () => void {
  // The main window is created after this runs, so its page is followed from when it is first seen.
  let followed: WebContents | undefined;
  const liveWindow = () => {
    const window = windowManager.getMainWindow();
    if (!window || window.isDestroyed()) return undefined;
    if (window.webContents !== followed) {
      followed = window.webContents;
      heartbeat.windowGone();
      followed.on('did-navigate', () => heartbeat.windowGone());
      followed.on('render-process-gone', () => heartbeat.windowGone());
    }
    return window.webContents.isCrashed() ? undefined : window;
  };
  const heartbeat: PushHeartbeat = new PushHeartbeat({
    send: sentAt => liveWindow()?.webContents.send('push-heartbeat:beat', sentAt),
    canJudge: () => {
      const window = liveWindow();
      return !!window && window.isVisible() && !window.isMinimized() && !window.webContents.isLoadingMainFrame();
    },
    log: logger,
  });
  const fromMainWindow = (event: IpcMainInvokeEvent) => event.sender.id === liveWindow()?.webContents.id;

  ipcMain.handle('push-heartbeat:confirm', (event, sentAt: unknown) => {
    if (fromMainWindow(event)) heartbeat.confirm(sentAt);
  });
  // The window asks this from the moment it listens, so the first question also starts the watch.
  ipcMain.handle('push-heartbeat:status', (event): PushStatus => {
    if (!fromMainWindow(event)) return { late: false, period: 0 };
    heartbeat.windowReady();
    return heartbeat.status();
  });
  heartbeat.start();
  return () => heartbeat.dispose();
}
