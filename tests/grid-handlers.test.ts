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
  constructor(public ids = new Set(['a', 'b', 'c'])) { super(); }
  windowIds = new Map<string, number | undefined>();
  getSession(id: string) { return this.ids.has(id) ? { id } : null; }
  updateSession(id: string, patch: { windowId?: number }) { this.windowIds.set(id, patch.windowId); }
}

/**
 * @param later sessions that belong to a profile runtime created after launch
 *              (a manager the setup never saw), keyed by session id.
 * @param active ids of the active profile; everything else is another profile's.
 */
function setup(prefs: Record<string, any> = {}, opts: { later?: Record<string, FakeSessions>; active?: string[] } = {}) {
  const sessions = new FakeSessions();
  const windowManager = new WindowManager();
  const main: any = { id: 1, isDestroyed: () => false, getBounds: () => ({ x: 0, y: 0, width: 2560, height: 1400 }), webContents: { id: 700, send: vi.fn() } };
  windowManager.setMainWindow(main);
  const saved: Array<[string, any]> = [];
  const configLoader = {
    getGridMonitorPrefs: (key: string) => prefs[key] ?? null,
    setGridMonitorPrefs: (key: string, patch: any) => { saved.push([key, patch]); },
  };
  const active = new Set(opts.active ?? ['a', 'b', 'c', ...Object.keys(opts.later ?? {})]);
  const runtimeRegistry = {
    findSessionOwner: (id: string) => (opts.later?.[id] ? { sessionManager: opts.later[id] } : sessions.ids.has(id) ? { sessionManager: sessions } : undefined),
    isSessionInActiveProfile: (id: string) => active.has(id),
  };
  const grid = setupGridHandlers(sessions as any, windowManager, configLoader as any, runtimeRegistry as any);
  const asMain = { sender: { id: main.webContents.id } };
  const asGrid = (index: number) => ({ sender: { id: electron.windows[index].webContents.id } });
  const call = (channel: string, event: any = asMain, ...args: any[]) => electron.handlers.get(channel)!(event, ...args);
  return { sessions, windowManager, main, saved, grid, call, asMain, asGrid };
}

describe('grid IPC handlers', () => {
  beforeEach(() => { electron.handlers.clear(); electron.windows.length = 0; vi.useRealTimers(); });

  it('closing the window sends every session home and drops the grid', () => {
    const t = setup();
    t.call('grid:open', t.asMain, ['a', 'b']);
    t.call('grid:pullToMain', t.asMain, 'b');

    electron.windows[0].close();

    expect(t.windowManager.getWindowIdForSession('a')).toBeUndefined();
    expect(t.sessions.windowIds.get('a')).toBeUndefined();
    expect(t.call('grid:getSnapshot')).toEqual({ grids: [] });
  });

  it('a closed session leaves its tile and the last one closes the window', () => {
    const t = setup();
    t.call('grid:open', t.asMain, ['a', 'b']);

    // Main announces removals through the composition's per-runtime session-removed path.
    t.grid.controller.sessionGone('a');
    expect(t.call('grid:getSnapshot').grids[0].sessionIds).toEqual(['b']);
    expect(electron.windows[0].close).not.toHaveBeenCalled();

    t.grid.controller.sessionGone('b');
    expect(electron.windows[0].close).toHaveBeenCalled();
  });

  it('holds sessions of a profile runtime created after launch: their manager, not the first one, is updated', () => {
    const later = new FakeSessions(new Set(['n1']));
    const t = setup({}, { later: { n1: later } });

    expect(t.call('grid:open', t.asMain, ['n1', 'a'])).toMatchObject({ success: true });

    expect(later.windowIds.get('n1')).toBe(electron.windows[0].id);
    expect(t.sessions.windowIds.has('n1')).toBe(false);
    expect(t.sessions.windowIds.get('a')).toBe(electron.windows[0].id);
  });

  describe('gamepad routing: which window has focus', () => {
    it('moving from one grid to the next ends on the second, however the events interleave', () => {
      const t = setup();
      t.call('grid:open', t.asMain, ['a']);
      t.call('grid:open', t.asMain, ['b']);

      electron.windows[0].emit('focus');
      electron.windows[1].emit('focus');
      electron.windows[0].emit('blur');

      expect(t.call('grid:getPadOwner')).toBe(2);
    });

    it('closing the focused grid hands the pad back to the main window', () => {
      const t = setup();
      t.call('grid:open', t.asMain, ['a']);
      electron.windows[0].emit('focus');

      electron.windows[0].close();

      expect(t.call('grid:getPadOwner')).toBeNull();
      const padOwnerSends = t.main.webContents.send.mock.calls.filter((c: any[]) => c[0] === 'grid:pad-owner');
      expect(padOwnerSends.at(-1)).toEqual(['grid:pad-owner', null]);
    });
  });

  describe('profile gate', () => {
    it('refuses to open a session that is not in the active profile, and opens nothing', () => {
      const t = setup({}, { active: ['a'] });
      expect(t.call('grid:open', t.asMain, ['a', 'b'])).toMatchObject({ success: false });
      expect(electron.windows).toHaveLength(0);
      expect(t.call('grid:getSnapshot')).toEqual({ grids: [] });
    });
  });

  describe('who may move a session', () => {
    it('lets the main window and the owning grid pull a session back, but not another grid or a stranger', () => {
      const t = setup();
      t.call('grid:open', t.asMain, ['a']);
      t.call('grid:open', t.asMain, ['b']);

      expect(t.call('grid:pullToMain', t.asGrid(1), 'a')).toMatchObject({ success: false });
      expect(t.call('grid:pullToMain', { sender: { id: 31337 } }, 'a')).toMatchObject({ success: false });
      expect(t.call('grid:pullToMain', t.asGrid(0), 'a')).toEqual({ success: true });
      expect(t.call('grid:pullToMain', t.asMain, 'b')).toEqual({ success: true });
    });

    it('lets only the owning grid take a placeholder back or drop it', () => {
      const t = setup();
      t.call('grid:open', t.asMain, ['a']);
      t.call('grid:open', t.asMain, ['b']);
      t.call('grid:pullToMain', t.asMain, 'a');

      expect(t.call('grid:takeBack', t.asMain, 'a')).toMatchObject({ success: false });
      expect(t.call('grid:takeBack', t.asGrid(1), 'a')).toMatchObject({ success: false });
      expect(t.call('grid:removeTile', t.asMain, 'a')).toMatchObject({ success: false });
      expect(t.call('grid:removeTile', t.asGrid(1), 'a')).toMatchObject({ success: false });
      expect(t.call('grid:getSnapshot').grids.find((g: any) => g.id === 1).sessionIds).toEqual(['a']);

      expect(t.call('grid:takeBack', t.asGrid(0), 'a')).toEqual({ success: true });
      t.call('grid:pullToMain', t.asMain, 'a');
      expect(t.call('grid:removeTile', t.asGrid(0), 'a')).toEqual({ success: true });
    });

    it('refuses every move for a session of another profile', () => {
      const t = setup({}, { active: ['a'] });
      t.call('grid:open', t.asMain, ['a']);
      expect(t.call('grid:pullToMain', t.asMain, 'b')).toMatchObject({ success: false });
      expect(t.call('grid:focusSession', t.asMain, 'b')).toMatchObject({ success: false });
    });
  });
});
