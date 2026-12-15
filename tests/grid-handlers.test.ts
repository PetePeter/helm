/**
 * The Electron edge of the grid window: window creation, per-monitor bounds and
 * the grid:* IPC surface. Electron itself is the fake; the registry, controller
 * and window manager are real.
 */
import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => {
  const handlers = new Map<string, (event: any, ...args: any[]) => any>();
  const windows: any[] = [];
  const display = {
    id: 7, size: { width: 2560, height: 1440 }, scaleFactor: 1,
    bounds: { x: 0, y: 0, width: 2560, height: 1440 }, workArea: { x: 0, y: 0, width: 2560, height: 1400 },
  };
  const BrowserWindow = vi.fn(function (this: any, options: Record<string, unknown>) {
    const listeners = new Map<string, Array<(...a: any[]) => void>>();
    this.id = 200 + windows.length;
    this.options = options;
    this.destroyed = false;
    this.loadFile = vi.fn().mockResolvedValue(undefined);
    this.setMenuBarVisibility = vi.fn();
    this.on = vi.fn((event: string, cb: (...a: any[]) => void) => { listeners.set(event, [...(listeners.get(event) ?? []), cb]); });
    this.emit = (event: string) => (listeners.get(event) ?? []).forEach(cb => cb());
    this.webContents = { id: 900 + windows.length, on: vi.fn(), send: vi.fn(), setVisualZoomLevelLimits: vi.fn(), setWindowOpenHandler: vi.fn() };
    this.isDestroyed = () => this.destroyed;
    this.close = vi.fn(() => { this.destroyed = true; this.emit('closed'); });
    this.isMaximized = () => false;
    this.isMinimized = () => false;
    this.isFullScreen = () => false;
    this.getBounds = () => ({ x: 100, y: 100, width: 1500, height: 900 });
    this.show = vi.fn(); this.focus = vi.fn(); this.restore = vi.fn();
    windows.push(this);
  });
  return { handlers, windows, display, BrowserWindow };
});

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((channel: string, handler: any) => { electron.handlers.set(channel, handler); }) },
  BrowserWindow: electron.BrowserWindow,
  screen: {
    getAllDisplays: () => [electron.display],
    getPrimaryDisplay: () => electron.display,
    getDisplayMatching: () => electron.display,
  },
  shell: { openExternal: vi.fn() },
}));
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { setupGridHandlers } from '../src/electron/ipc/grid-handlers';
import { WindowManager } from '../src/electron/window-manager';

class FakeSessions extends EventEmitter {
  ids = new Set(['a', 'b', 'c']);
  windowIds = new Map<string, number | undefined>();
  getSession(id: string) { return this.ids.has(id) ? { id } : null; }
  updateSession(id: string, patch: { windowId?: number }) { this.windowIds.set(id, patch.windowId); }
}

function setup(prefs: Record<string, any> = {}) {
  const sessions = new FakeSessions();
  const windowManager = new WindowManager();
  const main: any = { id: 1, isDestroyed: () => false, getBounds: () => ({ x: 0, y: 0, width: 2560, height: 1400 }), webContents: { send: vi.fn() } };
  windowManager.setMainWindow(main);
  const saved: Array<[string, any]> = [];
  const configLoader = {
    getGridMonitorPrefs: (key: string) => prefs[key] ?? null,
    setGridMonitorPrefs: (key: string, patch: any) => { saved.push([key, patch]); },
  };
  const grid = setupGridHandlers(sessions as any, windowManager, configLoader as any);
  const call = (channel: string, event: any = {}, ...args: any[]) => electron.handlers.get(channel)!(event, ...args);
  return { sessions, windowManager, main, saved, grid, call };
}

describe('grid IPC handlers', () => {
  beforeEach(() => { electron.handlers.clear(); electron.windows.length = 0; vi.useRealTimers(); });

  it('opens a plain window for the sessions and tells every window where they live', () => {
    const t = setup();

    const result = t.call('grid:open', {}, ['a', 'b']);

    expect(result).toEqual({ success: true, gridId: 1 });
    const win = electron.windows[0];
    expect(win.options).toMatchObject({ title: 'Helm - Grid 1' });
    expect(win.options.webPreferences).toMatchObject({ contextIsolation: true, nodeIntegration: false });
    expect(win.options.parent).toBeUndefined();
    expect(win.loadFile).toHaveBeenCalledWith(expect.any(String), { query: { grid: '1', gridId: '1' } });
    expect(t.windowManager.getWindowIdForSession('a')).toBe(win.id);
    expect(t.sessions.windowIds.get('b')).toBe(win.id);
    expect(t.main.webContents.send).toHaveBeenCalledWith('grid:changed', { grids: [{ id: 1, name: 'Grid 1', sessionIds: ['a', 'b'], inMain: [] }] });
  });

  it('rejects a malformed session list before touching anything', () => {
    const t = setup();
    expect(t.call('grid:open', {}, 'a')).toMatchObject({ success: false });
    expect(t.call('grid:open', {}, [1, 2])).toMatchObject({ success: false });
    expect(electron.windows).toHaveLength(0);
  });

  it('opens at the bounds remembered for that monitor, else centred and large', () => {
    const remembered = setup({ '2560x1440@100': { bounds: { x: 300, y: 200, width: 1600, height: 900 } } });
    remembered.call('grid:open', {}, ['a']);
    expect(electron.windows[0].options).toMatchObject({ x: 300, y: 200, width: 1600, height: 900 });

    electron.handlers.clear();
    const fresh = setup();
    fresh.call('grid:open', {}, ['b']);
    const opts = electron.windows[1].options;
    expect(opts.width).toBe(Math.round(2560 * 0.85));
    expect(opts.x).toBeGreaterThan(0);
  });

  it('remembers bounds for the monitor the window is on, debounced', () => {
    vi.useFakeTimers();
    const t = setup();
    t.call('grid:open', {}, ['a']);
    electron.windows[0].emit('move');
    electron.windows[0].emit('resize');
    expect(t.saved).toEqual([]);

    vi.advanceTimersByTime(300);

    expect(t.saved).toEqual([['2560x1440@100', { bounds: { x: 100, y: 100, width: 1500, height: 900 } }]]);
  });

  it('closing the window sends every session home and drops the grid', () => {
    const t = setup();
    t.call('grid:open', {}, ['a', 'b']);
    t.call('grid:pullToMain', {}, 'b');

    electron.windows[0].close();

    expect(t.windowManager.getWindowIdForSession('a')).toBeUndefined();
    expect(t.sessions.windowIds.get('a')).toBeUndefined();
    expect(t.call('grid:getSnapshot')).toEqual({ grids: [] });
  });

  it('a closed session leaves its tile and the last one closes the window', () => {
    const t = setup();
    t.call('grid:open', {}, ['a', 'b']);

    t.sessions.emit('session:removed', { session: { id: 'a' } });
    expect(t.call('grid:getSnapshot').grids[0].sessionIds).toEqual(['b']);
    expect(electron.windows[0].close).not.toHaveBeenCalled();

    t.sessions.emit('session:removed', { session: { id: 'b' } });
    expect(electron.windows[0].close).toHaveBeenCalled();
  });

  it('tells a grid window who it is, and remembers its font for its monitor only', () => {
    const t = setup({ '2560x1440@100': { font: 12 } });
    t.call('grid:open', {}, ['a']);
    const sender = { sender: { id: electron.windows[0].webContents.id } };

    expect(t.call('grid:getWindowInfo', sender)).toEqual({ id: 1, name: 'Grid 1', font: 12 });
    expect(t.call('grid:getWindowInfo', { sender: { id: 12345 } })).toBeNull();

    t.call('grid:setFont', sender, 99);
    expect(t.saved.at(-1)).toEqual(['2560x1440@100', { font: 24 }]);
    expect(t.call('grid:setFont', { sender: { id: 12345 } }, 14)).toEqual({ success: false });
  });

  it('routes session:updated for a grid member, placed or placeholder, to its grid window', () => {
    const t = setup();
    t.call('grid:open', {}, ['a', 'b']);
    t.call('grid:pullToMain', {}, 'b');

    expect(t.grid.windowForSession('a')).toBe(electron.windows[0]);
    expect(t.grid.windowForSession('b')).toBe(electron.windows[0]);
    expect(t.grid.windowForSession('c')).toBeUndefined();
  });

  it('focusing a session raises its grid window and asks it to focus the tile', () => {
    const t = setup();
    t.call('grid:open', {}, ['a']);

    expect(t.call('grid:focusSession', {}, 'a')).toEqual({ success: true });

    expect(electron.windows[0].focus).toHaveBeenCalled();
    expect(electron.windows[0].webContents.send).toHaveBeenCalledWith('grid:focus-tile', 'a');
  });
});
