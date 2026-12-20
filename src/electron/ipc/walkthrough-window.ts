import { BrowserWindow, ipcMain, screen, type Rectangle } from 'electron';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getRendererHtmlPath } from '../../utils/app-paths.js';
import { applyNavigationPolicy } from '../navigation-policy.js';
import { resolveWindowIconPath } from '../window-icon.js';
import type { SessionRemovedEvent } from '../../types/session.js';
import type { SessionManager } from '../../session/manager.js';
import type { WindowManager } from '../window-manager.js';

export function clampWalkthroughBounds(saved: Rectangle, area: Rectangle): Rectangle {
  const width = Math.min(area.width, Math.max(800, saved.width));
  const height = Math.min(area.height, Math.max(480, saved.height));
  return {
    width, height,
    x: Math.max(area.x, Math.min(saved.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(saved.y, area.y + area.height - height)),
  };
}

function restoreBounds(path: string) {
  try {
    if (existsSync(path)) {
      const { x, y, width, height, displayId } = JSON.parse(readFileSync(path, 'utf8'));
      if ([x, y, width, height].every(Number.isSafeInteger) && width > 0 && height > 0) {
        const saved = { x, y, width, height };
        const display = screen.getAllDisplays().find(item => item.id === displayId) ?? screen.getDisplayMatching(saved);
        return clampWalkthroughBounds(saved, display.workArea);
      }
    }
  } catch (error) {
    console.warn('Cannot restore walkthrough bounds', error);
  }
  const area = screen.getPrimaryDisplay().workArea;
  return clampWalkthroughBounds({ x: area.x + 40, y: area.y + 40, width: 1400, height: 900 }, area);
}

export function registerWalkthroughWindow(base: string, configDir: string,
  windows: Pick<WindowManager, 'registerWindow' | 'unregisterWindow' | 'getAllWindows'>,
  sessions: Pick<SessionManager, 'on'>,
  hasSession: (id: string) => boolean, changed: (owner: string | null) => void) {
  const path = join(configDir, 'walkthrough-window.json');
  let current: { win: BrowserWindow; owner: string } | undefined;
  sessions.on('session:removed', ({ session }: SessionRemovedEvent) => {
    if (current?.owner === session.id && !current.win.isDestroyed()) current.win.close();
  });
  ipcMain.handle('walkthrough:window', async ({ sender, senderFrame }, action: string, owner?: string) => {
    if (senderFrame !== sender.mainFrame || !windows.getAllWindows().some(win => win.webContents === sender)) {
      throw new Error('Expected a Helm window');
    }
    if (action === 'state') return current?.owner ?? null;
    if (action !== 'open' && action !== 'focus') throw new Error('Unknown window action');
    if (current && !current.win.isDestroyed()) {
      const { win } = current;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      return current.owner;
    }
    if (action === 'focus') return null;
    if (!owner || typeof owner !== 'string' || !hasSession(owner)) throw new Error('Missing presenter');
    const bounds = restoreBounds(path);
    const win = new BrowserWindow({
      ...bounds, minWidth: Math.min(800, bounds.width), minHeight: Math.min(480, bounds.height),
      title: 'Walkthrough · Helm', icon: resolveWindowIconPath(base),
      webPreferences: { preload: join(base, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: false },
    });
    const id = win.id;
    current = { win, owner };
    windows.registerWindow(id, win);
    win.on('close', () => {
      try {
        const normal = win.getNormalBounds();
        const displayId = screen.getDisplayMatching(normal).id;
        writeFileSync(path, JSON.stringify({ ...normal, displayId }));
      } catch (error) {
        console.warn('Cannot save walkthrough bounds', error);
      }
    });
    win.on('closed', () => {
      windows.unregisterWindow(id);
      if (current?.win !== win) return;
      current = undefined;
      changed(null);
    });
    try {
      applyNavigationPolicy(win);
      changed(owner);
      await win.loadFile(getRendererHtmlPath(base), { query: { walkthroughOwner: owner } });
      return owner;
    } catch (error) {
      if (!win.isDestroyed()) win.destroy();
      throw error;
    }
  });
}
