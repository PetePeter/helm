/**
 * Grid IPC handlers — the Electron edge of the multi-session grid window.
 *
 * Placement rules live in `GridRegistry`, the PTY ownership handshake in
 * `GridController`; this file only creates the plain OS windows, remembers their
 * bounds per monitor and exposes the controller over IPC. See docs/grid-window.md.
 */

import { BrowserWindow, ipcMain, screen } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import type { SessionManager } from '../../session/manager.js';
import type { WindowManager } from '../window-manager.js';
import type { ConfigLoader } from '../../config/loader.js';
import type { ProfileRuntimeRegistry } from '../../session/profile-runtime-registry.js';
import { GridRegistry } from '../../session/grid-registry.js';
import { GridController, type GridWindowPort } from '../grid-controller.js';
import { GridPadFocusTracker } from '../grid-pad-focus.js';
import { monitorKey, pickGridDisplay, resolveGridBounds } from '../grid-bounds.js';
import { resolveWindowIconPath } from '../window-icon.js';
import { applyNavigationPolicy } from '../navigation-policy.js';
import { getRendererHtmlPath } from '../../utils/app-paths.js';
import { logger } from '../../utils/logger.js';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { clampGridFont, type GridWindowInfo } from '../../types/grid.js';

export interface GridHandlers {
  controller: GridController;
  /** Grid window showing `sessionId`'s tile, placed or placeholder. */
  windowForSession(sessionId: string): BrowserWindow | undefined;
}

export function setupGridHandlers(
  sessionManager: SessionManager,
  windowManager: WindowManager,
  configLoader?: ConfigLoader,
  /**
   * Resolves which profile runtime owns a session (including runtimes created after
   * launch) and whether it is in the active profile. Without it, `sessionManager`
   * owns everything and every session counts as active.
   */
  runtimeRegistry?: Pick<ProfileRuntimeRegistry, 'findSessionOwner' | 'isSessionInActiveProfile'>,
): GridHandlers {
  const registry = new GridRegistry();
  const browserWindows = new Map<number, BrowserWindow>();
  const padFocus = new GridPadFocusTracker();

  const broadcast = (snapshot: unknown): void => {
    for (const win of windowManager.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('grid:changed', snapshot);
    }
  };

  // The pad reaches every visible window; this is how exactly one of them acts.
  const broadcastPadOwner = (): void => {
    for (const win of windowManager.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('grid:pad-owner', padFocus.focusedGridId);
    }
  };

  const openWindow = (gridId: number): GridWindowPort => {
    const mainWin = windowManager.getMainWindow();
    const displays = screen.getAllDisplays();
    const mainDisplay = mainWin && !mainWin.isDestroyed()
      ? screen.getDisplayMatching(mainWin.getBounds())
      : screen.getPrimaryDisplay();
    const display = pickGridDisplay(displays, mainDisplay.id);
    const key = monitorKey(display);
    const bounds = resolveGridBounds(configLoader?.getGridMonitorPrefs(key)?.bounds, display.workArea);

    const here = dirname(fileURLToPath(import.meta.url));
    const win = new BrowserWindow({
      ...bounds,
      minWidth: 480,
      minHeight: 360,
      title: `Helm - Grid ${gridId}`,
      icon: resolveWindowIconPath(here),
      backgroundColor: '#0a0a0a',
      webPreferences: {
        preload: join(here, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });
    // A plain OS window: no dock menu and nothing to drag into the dock.
    win.setMenuBarVisibility(false);
    // Ctrl+wheel is grid zoom here; Chromium's own page zoom must not fight it.
    void win.webContents.setVisualZoomLevelLimits(1, 1);
    applyNavigationPolicy(win);

    void Promise.resolve(win.loadFile(getRendererHtmlPath(here), { query: { grid: '1', gridId: String(gridId) } }))
      .catch((error) => {
        logger.error(`[Grid] Renderer failed to load for Grid ${gridId}: ${error}`);
        if (!win.isDestroyed()) win.close();
      });

    windowManager.registerWindow(win.id, win);
    browserWindows.set(gridId, win);

    // Bounds follow the monitor the window is on now, not the one it opened on.
    let boundsTimer: ReturnType<typeof setTimeout> | null = null;
    const persistBounds = (): void => {
      if (!configLoader) return;
      if (boundsTimer) clearTimeout(boundsTimer);
      boundsTimer = setTimeout(() => {
        boundsTimer = null;
        if (win.isDestroyed() || win.isMaximized() || win.isMinimized() || win.isFullScreen()) return;
        const current = win.getBounds();
        configLoader.setGridMonitorPrefs(monitorKey(screen.getDisplayMatching(current)), { bounds: current });
      }, 250);
    };
    win.on('resize', persistBounds);
    win.on('move', persistBounds);

    // A renderer crash does not necessarily destroy its window; close it so the
    // sessions return to main instead of hanging in a dead tile area.
    win.webContents.on('render-process-gone', (_event, details) => {
      logger.error(`[Grid] Renderer gone for Grid ${gridId}: reason=${details.reason}, exitCode=${details.exitCode}`);
      if (!win.isDestroyed()) win.close();
    });

    win.on('focus', () => { if (padFocus.onFocus(gridId)) broadcastPadOwner(); });
    win.on('blur', () => { if (padFocus.onBlur(gridId)) broadcastPadOwner(); });

    win.on('closed', () => {
      if (boundsTimer) clearTimeout(boundsTimer);
      browserWindows.delete(gridId);
      if (padFocus.onClosed(gridId)) broadcastPadOwner();
      controller.onWindowClosed(gridId);
    });

    return {
      windowId: win.id,
      focus: () => {
        if (win.isDestroyed()) return;
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      },
      close: () => { if (!win.isDestroyed()) win.close(); },
      focusTile: (sessionId: string) => {
        if (!win.isDestroyed()) win.webContents.send('grid:focus-tile', sessionId);
      },
    };
  };

  // Looked up per call, so a profile runtime created after launch is found like any other.
  const managerOf = (id: string): SessionManager =>
    runtimeRegistry?.findSessionOwner(id)?.sessionManager ?? sessionManager;
  const inActiveProfile = (id: string): boolean => !runtimeRegistry || runtimeRegistry.isSessionInActiveProfile(id);
  const controller = new GridController({
    registry,
    windowManager,
    sessions: {
      getSession: (id) => managerOf(id).getSession(id),
      updateSession: (id, patch) => { managerOf(id).updateSession(id, patch); },
    },
    openWindow,
    broadcast,
  });

  const gridIdForSender = (event: IpcMainInvokeEvent): number | undefined => {
    for (const [gridId, win] of browserWindows) {
      if (!win.isDestroyed() && win.webContents.id === event.sender.id) return gridId;
    }
    return undefined;
  };

  const isMainSender = (event: IpcMainInvokeEvent): boolean => {
    const main = windowManager.getMainWindow();
    return !!main && !main.isDestroyed() && main.webContents.id === event.sender?.id;
  };
  /** The grid window that holds this session's tile (placed or placeholder) is the one asking. */
  const isOwningGridSender = (event: IpcMainInvokeEvent, sessionId: string): boolean => {
    const gridId = registry.gridOf(sessionId);
    return gridId !== undefined && gridIdForSender(event) === gridId;
  };
  const denied = (error: string) => ({ success: false as const, error });
  const wrongProfile = (sessionId: unknown): boolean => typeof sessionId !== 'string' || !inActiveProfile(sessionId);

  ipcMain.handle('grid:open', (event, sessionIds: unknown) => {
    if (!Array.isArray(sessionIds) || sessionIds.some(id => typeof id !== 'string')) {
      return denied('Invalid session list');
    }
    if (!isMainSender(event)) return denied('Only the main window opens a grid');
    if (sessionIds.some(id => wrongProfile(id))) return denied('Session does not belong to the active profile');
    return controller.open(sessionIds as string[]);
  });

  ipcMain.handle('grid:getSnapshot', () => controller.getSnapshot());

  /** The grid window with OS focus, for a window that (re)loads after the last focus change. */
  ipcMain.handle('grid:getPadOwner', () => padFocus.focusedGridId);

  ipcMain.handle('grid:getWindowInfo', (event): GridWindowInfo | null => {
    const gridId = gridIdForSender(event);
    const win = gridId === undefined ? undefined : browserWindows.get(gridId);
    if (gridId === undefined || !win) return null;
    const prefs = configLoader?.getGridMonitorPrefs(monitorKey(screen.getDisplayMatching(win.getBounds())));
    return { id: gridId, name: `Grid ${gridId}`, font: prefs?.font ?? null };
  });

  // The session list (main window) or the tile's own grid may send a session back to main.
  ipcMain.handle('grid:pullToMain', (event, sessionId: string) => {
    if (wrongProfile(sessionId)) return denied('Session does not belong to the active profile');
    if (!isMainSender(event) && !isOwningGridSender(event, sessionId)) return denied('Not the session\'s window');
    return controller.pullToMain(sessionId);
  });
  // A placeholder is the grid's own tile: only that grid takes it back or drops it.
  ipcMain.handle('grid:takeBack', (event, sessionId: string) => {
    if (wrongProfile(sessionId)) return denied('Session does not belong to the active profile');
    if (!isOwningGridSender(event, sessionId)) return denied('Not the session\'s grid');
    return controller.takeBack(sessionId);
  });
  ipcMain.handle('grid:removeTile', (event, sessionId: string) => {
    if (wrongProfile(sessionId)) return denied('Session does not belong to the active profile');
    if (!isOwningGridSender(event, sessionId)) return denied('Not the session\'s grid');
    return controller.removeTile(sessionId);
  });
  ipcMain.handle('grid:focusSession', (_event, sessionId: string) => {
    if (wrongProfile(sessionId)) return denied('Session does not belong to the active profile');
    return controller.focusSession(sessionId);
  });

  ipcMain.handle('grid:setFont', (event, font: number) => {
    const gridId = gridIdForSender(event);
    const win = gridId === undefined ? undefined : browserWindows.get(gridId);
    if (!win || !configLoader) return { success: false };
    configLoader.setGridMonitorPrefs(monitorKey(screen.getDisplayMatching(win.getBounds())), { font: clampGridFont(font) });
    return { success: true };
  });

  return {
    controller,
    windowForSession: (sessionId: string) => {
      const gridId = registry.gridOf(sessionId);
      const win = gridId === undefined ? undefined : browserWindows.get(gridId);
      return win && !win.isDestroyed() ? win : undefined;
    },
  };
}
