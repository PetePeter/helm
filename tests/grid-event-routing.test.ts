/**
 * A session held by a grid window still has panes in the MAIN window (memories,
 * the terminal pane's handover bar, the pattern-schedule badge). Events about
 * the session must reach both windows; only `pty:data` stays single-owner.
 */
import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProfileRuntimeRegistry } from '../src/session/profile-runtime-registry';

const handlers = new Map<string, Function>();
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn((c: string, h: Function) => { handlers.set(c, h); }), removeHandler: vi.fn() } }));
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../src/session/initial-prompt.js', () => ({ scheduleInitialPrompt: vi.fn(() => null) }));

import { WindowManager } from '../src/electron/window-manager';
import { setupHandoverHandlers } from '../src/electron/ipc/handover-handlers';
import { setupPtyHandlers } from '../src/electron/ipc/pty-handlers';
import { SessionManager } from '../src/session/manager';

function fakeWindow(id: number) {
  return { id, webContents: { id: id + 1000, send: vi.fn() }, isDestroyed: vi.fn(() => false) } as any;
}

function setupWindows() {
  const windowManager = new WindowManager();
  const main = fakeWindow(1);
  const grid = fakeWindow(2);
  windowManager.setMainWindow(main);
  windowManager.registerWindow(grid.id, grid);
  windowManager.assignSessionToWindow('held', grid.id);
  return { windowManager, main, grid };
}

describe('WindowManager.getWindowsForSession', () => {
  it('is just the main window for a session in main', () => {
    const { windowManager, main } = setupWindows();
    expect(windowManager.getWindowsForSession('free')).toEqual([main]);
  });

  it('is the main window and the owning grid for a session in a grid, never the same window twice', () => {
    const { windowManager, main, grid } = setupWindows();
    expect(windowManager.getWindowsForSession('held')).toEqual([main, grid]);
  });

  it('skips a destroyed owner', () => {
    const { windowManager, main, grid } = setupWindows();
    grid.isDestroyed.mockReturnValue(true);
    expect(windowManager.getWindowsForSession('held')).toEqual([main]);
  });
});

describe('handover events', () => {
  it('reach the main window and the grid holding the session', () => {
    const { windowManager, main, grid } = setupWindows();
    const handover = Object.assign(new EventEmitter(), { cancel: vi.fn(), sendNow: vi.fn(), isPending: vi.fn(), peek: vi.fn(), pendingIds: vi.fn(() => []) });
    setupHandoverHandlers(handover as any, windowManager);

    handover.emit('handover-armed', { sessionId: 'held' });
    handover.emit('handover-delivered', { sessionId: 'held' });
    handover.emit('handover-lost', { sessionId: 'held', reason: 'gone' });

    for (const win of [main, grid]) {
      expect(win.webContents.send.mock.calls.map((c: any[]) => c[0])).toEqual(['handover:armed', 'handover:delivered', 'handover:lost']);
    }
  });
});

describe('pattern schedule events', () => {
  beforeEach(() => handlers.clear());

  it('reach the main window and the grid holding the session', () => {
    const { windowManager, main, grid } = setupWindows();
    const patternMatcher = Object.assign(new EventEmitter(), { processOutput: vi.fn(), cancelSchedule: vi.fn() });
    const sessionManager = { getSession: vi.fn(), updateSession: vi.fn(), removeSession: vi.fn(), hasSession: () => true };
    const ptyManager = Object.assign(new EventEmitter(), { setActivityMarker: vi.fn(), setWriteGate: vi.fn(), setDeliveryGate: vi.fn() });
    const stateDetector = Object.assign(new EventEmitter(), { markActive: vi.fn() });
    const registry = new ProfileRuntimeRegistry([{
      userProfileId: 'admin', sessionManager, patternMatcher,
      startupPromptWatcher: { processOutput: vi.fn(), removeSession: vi.fn() }, timeTracker: { noteAiActivity: vi.fn() },
    } as any], () => 'admin');
    setupPtyHandlers(ptyManager as any, stateDetector as any, sessionManager as any, new EventEmitter() as any, windowManager, undefined, undefined, undefined, patternMatcher as any, undefined, undefined, registry as any);

    patternMatcher.emit('schedule-created', { sessionId: 'held' });
    patternMatcher.emit('schedule-fired', { sessionId: 'held' });
    patternMatcher.emit('schedule-cancelled', { sessionId: 'held' });

    for (const win of [main, grid]) {
      expect(win.webContents.send.mock.calls.map((c: any[]) => c[0])).toEqual([
        'pattern:schedule-created', 'pattern:schedule-fired', 'pattern:schedule-cancelled',
      ]);
    }
  });

  it('keeps terminal output single-owner: only the grid holding the session gets pty:data', () => {
    const { windowManager, main, grid } = setupWindows();
    const sessionManager = { getSession: vi.fn(), updateSession: vi.fn(), removeSession: vi.fn(), hasSession: () => true };
    const patternMatcher = Object.assign(new EventEmitter(), { processOutput: vi.fn() });
    const ptyManager = Object.assign(new EventEmitter(), { setActivityMarker: vi.fn(), setWriteGate: vi.fn(), setDeliveryGate: vi.fn() });
    const stateDetector = Object.assign(new EventEmitter(), { markActive: vi.fn(), processOutput: vi.fn(), isHooked: () => false });
    const registry = new ProfileRuntimeRegistry([{
      userProfileId: 'admin', sessionManager, patternMatcher,
      startupPromptWatcher: { processOutput: vi.fn(), removeSession: vi.fn() }, timeTracker: { noteAiActivity: vi.fn() },
    } as any], () => 'admin');
    setupPtyHandlers(ptyManager as any, stateDetector as any, sessionManager as any, new EventEmitter() as any, windowManager, undefined, undefined, undefined, patternMatcher as any, undefined, undefined, registry as any);

    ptyManager.emit('data', 'held', 'hello');

    expect(grid.webContents.send).toHaveBeenCalledWith('pty:data', 'held', 'hello');
    expect(main.webContents.send).not.toHaveBeenCalled();
  });

  it('records the terminal title on the session, so a view created later (returned from a grid) still has it', () => {
    const { windowManager } = setupWindows();
    const sessionManager = new SessionManager();
    sessionManager.addSession({ id: 'held', name: 's4', cliType: 'shell', processId: 1 }, true);
    const updates: Array<string | undefined> = [];
    sessionManager.on('session:updated', e => updates.push(e.title));
    const ptyManager = Object.assign(new EventEmitter(), { setActivityMarker: vi.fn(), setWriteGate: vi.fn(), setDeliveryGate: vi.fn() });
    const stateDetector = Object.assign(new EventEmitter(), { markActive: vi.fn(), processOutput: vi.fn(), isHooked: () => false });
    setupPtyHandlers(ptyManager as any, stateDetector as any, sessionManager, new EventEmitter() as any, windowManager);

    ptyManager.emit('data', 'held', '\x1b]0;C:\\WINDOWS\\SYSTEM32\\cmd.exe - cmd.exe\x07');
    ptyManager.emit('data', 'held', '\x1b]0;C:\\WINDOWS\\SYSTEM32\\cmd.exe - cmd.exe\x07dir\r\n');

    expect(sessionManager.getSession('held')?.title).toBe('C:\\WINDOWS\\SYSTEM32\\cmd.exe - cmd.exe');
    expect(updates).toHaveLength(1); // an unchanged title is not re-broadcast
  });
});
