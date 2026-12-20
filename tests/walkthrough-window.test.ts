import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { registerWalkthroughWindow } from '../src/electron/ipc/walkthrough-window.js';

const handle = vi.hoisted(() => vi.fn());
const area = { x: -1200, y: 0, width: 1200, height: 800 };
const created: WindowStub[] = [];
class WindowStub extends EventEmitter {
  id = created.length + 1;
  constructor(readonly options: Electron.BrowserWindowConstructorOptions) {
    super();
    created.push(this);
  }
  isDestroyed = () => false;
  isMinimized = () => true;
  close = vi.fn(() => {
    this.emit('close');
    this.emit('closed');
  });
  restore = vi.fn();
  show = vi.fn();
  focus = vi.fn();
  loadFile = vi.fn();
  getNormalBounds = () => ({ x: -1180, y: 20, width: 930, height: 600 });
}
vi.mock('electron', () => ({
  ipcMain: { handle },
  get BrowserWindow() { return WindowStub; },
  screen: {
    getPrimaryDisplay: () => ({ id: 1, workArea: area }),
    getDisplayMatching: () => ({ id: 1, workArea: area }),
    getAllDisplays: () => [{ id: 1, workArea: area }],
  },
}));
vi.mock('../src/electron/navigation-policy.js', () => ({ applyNavigationPolicy: vi.fn() }));
vi.mock('../src/electron/window-icon.js', () => ({ resolveWindowIconPath: () => undefined }));
vi.mock('../src/utils/app-paths.js', () => ({ getRendererHtmlPath: () => 'index.html' }));

it('pins one isolated window, re-docks on close and restores bounds on the surviving display', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'walkthrough-'));
  try {
    const changed = vi.fn();
    const sessions = new EventEmitter();
    const sender = { mainFrame: {} };
    const windows = {
      registerWindow: vi.fn(), unregisterWindow: vi.fn(),
      getAllWindows: vi.fn().mockReturnValue([{ webContents: sender }]),
    };
    registerWalkthroughWindow(dir, dir, windows, sessions, id => id === 'owner', changed);
    const invoke = handle.mock.calls[0][1];
    const event = { sender, senderFrame: sender.mainFrame };
    await expect(invoke({ sender, senderFrame: {} }, 'open', 'owner')).rejects.toThrow('Helm window');
    await expect(invoke({ ...event, sender: { ...sender } }, 'open', 'owner')).rejects.toThrow('Helm window');
    await expect(invoke(event, 'open', 'unknown')).rejects.toThrow();
    await Promise.all([invoke(event, 'open', 'owner'), invoke(event, 'open', 'other')]);
    expect(created).toHaveLength(1);
    const win = created[0];
    expect(win.options.webPreferences).toMatchObject({ contextIsolation: true, nodeIntegration: false });
    expect(win.loadFile).toHaveBeenCalledWith('index.html', { query: { walkthroughOwner: 'owner' } });
    expect(win.restore).toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalled();
    expect(await invoke(event, 'state')).toBe('owner');
    win.emit('close');
    win.emit('closed');
    expect(changed.mock.calls).toEqual([['owner'], [null]]);
    expect(windows.unregisterWindow).toHaveBeenCalledWith(win.id);
    expect(await invoke(event, 'focus')).toBeNull();
    await invoke(event, 'open', 'owner');
    expect(created[1].options).toMatchObject(win.getNormalBounds());
    sessions.emit('session:removed', { session: { id: 'other' } });
    expect(created[1].close).not.toHaveBeenCalled();
    sessions.emit('session:removed', { session: { id: 'owner' } });
    expect(created[1].close).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenLastCalledWith(null);
    expect(await invoke(event, 'state')).toBeNull();
    Object.assign(area, { x: 0, width: 850 });
    await invoke(event, 'open', 'owner');
    expect(created[2].options).toMatchObject({ x: 0, y: 20, width: 850, height: 600 });
  } finally {
    rmSync(dir, { recursive: true });
  }
});
