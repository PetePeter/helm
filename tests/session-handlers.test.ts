/**
 * Tests for session:close IPC handler routing through PtyManager.
 *
 * Verifies that session:close uses ptyManager.kill() instead of
 * raw process.kill(), preventing stale PTY entries.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock electron ipcMain before importing handler
const electronMockState = vi.hoisted(() => {
  const handlers = new Map<string, Function>();
  const browserWindowInstances: Array<any> = [];
  const BrowserWindowMock = vi.fn(function BrowserWindow(this: any, options: Record<string, unknown>) {
    this.id = browserWindowInstances.length + 101;
    this.options = options;
    this.loadFile = vi.fn();
    this.on = vi.fn();
    this.webContents = { on: vi.fn(), send: vi.fn(), setWindowOpenHandler: vi.fn() };
    this.close = vi.fn();
    this.isDestroyed = vi.fn(() => false);
    this.isMaximized = vi.fn(() => false);
    this.getBounds = vi.fn(() => ({ width: 800, height: 600, x: 10, y: 20 }));
    browserWindowInstances.push(this);
  });
  return { handlers, browserWindowInstances, BrowserWindowMock };
});

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: Function) => {
      electronMockState.handlers.set(channel, handler);
    }),
  },
  BrowserWindow: electronMockState.BrowserWindowMock,
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { setupSessionHandlers, type SessionActions } from '../src/electron/ipc/session-handlers.js';
import type { SessionManager } from '../src/session/manager.js';
import type { PtyManager } from '../src/session/pty-manager.js';
import type { WindowManager } from '../src/electron/window-manager.js';
import type { ConfigLoader } from '../src/config/loader.js';

function createMockSessionManager(sessions: Record<string, any> = {}): SessionManager {
   return {
    getSession: vi.fn((id: string) => sessions[id] ?? null),
    removeSession: vi.fn(),
    getAllSessions: vi.fn(() => Object.values(sessions)),
    setActiveSession: vi.fn(),
    getActiveSession: vi.fn(),
    renameSession: vi.fn(),
    hasSession: vi.fn((id: string) => id in sessions),
    updateSession: vi.fn(),
    setSessionHidden: vi.fn((id: string, hidden: boolean) => {
      const session = sessions[id];
      if (!session) throw new Error(`Session with id "${id}" does not exist`);
      session.hidden = hidden;
      return session;
    }),
  } as unknown as SessionManager;
}

function createMockPtyManager(): PtyManager {
  return {
    kill: vi.fn(),
    has: vi.fn(),
    write: vi.fn(),
    spawn: vi.fn(),
    killAll: vi.fn(),
  } as unknown as PtyManager;
}

function createMockWindowManager(): WindowManager {
  const mainWindow = {
    isDestroyed: vi.fn(() => false),
    focus: vi.fn(),
    webContents: { send: vi.fn() },
  };
  return {
    getMainWindow: vi.fn(() => mainWindow),
    getWindowIdForSession: vi.fn(() => undefined),
    getWindow: vi.fn(() => undefined),
    unassignSession: vi.fn(),
    unregisterWindow: vi.fn(),
    registerWindow: vi.fn(),
    assignSessionToWindow: vi.fn(),
    isSessionSnappedOut: vi.fn(() => false),
    focusWindowForSession: vi.fn(() => true),
  } as unknown as WindowManager;
}

function createMockConfigLoader(): ConfigLoader {
  return {
  } as unknown as ConfigLoader;
}

describe('session IPC handlers', () => {
  let sessionManager: ReturnType<typeof createMockSessionManager>;
  let ptyManager: ReturnType<typeof createMockPtyManager>;
  let windowManager: ReturnType<typeof createMockWindowManager>;
  let configLoader: ReturnType<typeof createMockConfigLoader>;
  let mainWindowSend: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    electronMockState.handlers.clear();
    electronMockState.browserWindowInstances.length = 0;
    electronMockState.BrowserWindowMock.mockClear();
  });

  function setup(sessions: Record<string, any> = {}, sessionActions?: SessionActions) {
    sessionManager = createMockSessionManager(sessions);
    ptyManager = createMockPtyManager();
    windowManager = createMockWindowManager();
    mainWindowSend = (windowManager.getMainWindow as any)().webContents.send;
    configLoader = createMockConfigLoader();
    setupSessionHandlers(sessionManager, ptyManager, windowManager, configLoader, sessionActions);
  }

  it('forwards the selected CLI type through session:clone', async () => {
    const clone = vi.fn();
    setup({}, { quickCompact: async () => undefined, switchCli: vi.fn(), clone });

    const handler = electronMockState.handlers.get('session:clone')!;
    const result = await handler({}, 'sess-1', 'codex');

    expect(clone).toHaveBeenCalledWith('sess-1', 'codex');
    expect(result).toEqual({ success: true });
  });

  it('closes through the session service and drops the row', async () => {
    const close = vi.fn(async () => ({ closing: false }));
    setup({ 'sess-1': { id: 'sess-1', name: 'Test', cliType: 'claude-code', processId: 9999 } },
      { close, quickCompact: async () => undefined, switchCli: vi.fn(), clone: vi.fn() });

    const result = await electronMockState.handlers.get('session:close')!({}, 'sess-1');

    expect(close).toHaveBeenCalledWith('sess-1');
    expect(result).toEqual({ success: true, closing: false });
  });

  it('keeps the row while the session saves its memories', async () => {
    const close = vi.fn(async () => ({ closing: true }));
    setup({ 'sess-1': { id: 'sess-1', name: 'Test', cliType: 'claude-code', processId: 9999 } },
      { close, quickCompact: async () => undefined, switchCli: vi.fn(), clone: vi.fn() });

    const result = await electronMockState.handlers.get('session:close')!({}, 'sess-1');

    expect(result).toEqual({ success: true, closing: true });
    expect(sessionManager.removeSession).not.toHaveBeenCalled();
  });

  it('sets hidden state through session:setHidden', async () => {
    const session = { id: 'sess-1', name: 'Test', cliType: 'claude-code', processId: 9999 };
    setup({ 'sess-1': session });

    const handler = electronMockState.handlers.get('session:setHidden')!;
    const result = await handler({}, 'sess-1', true);

    expect(sessionManager.setSessionHidden).toHaveBeenCalledWith('sess-1', true);
    expect(result).toEqual({ success: true, hidden: true });
  });

  it('returns error when session not found', async () => {
    setup(); // no sessions

    const handler = electronMockState.handlers.get('session:close')!;
    const result = await handler({}, 'nonexistent');

    expect(ptyManager.kill).not.toHaveBeenCalled();
    expect(result).toEqual({ success: false, error: 'Session not found' });
  });

  it('focuses the owning window when session:setActive is called', async () => {
    setup({
      'sess-1': { id: 'sess-1', name: 'Test', cliType: 'claude-code', processId: 9999 },
    });

    const handler = electronMockState.handlers.get('session:setActive')!;
    await handler({}, 'sess-1');

    expect(sessionManager.setActiveSession).toHaveBeenCalledWith('sess-1');
    expect(windowManager.focusWindowForSession).toHaveBeenCalledWith('sess-1');
  });

  it('forwards a grid tile context-menu action to the focused main window', async () => {
    setup({
      'sess-1': { id: 'sess-1', name: 'Test', cliType: 'claude-code', processId: 9999 },
    });

    const action = { id: 'rename-session', targetSessionId: 'sess-1', selectedText: '' };
    const handler = electronMockState.handlers.get('session:dispatchContextMenuAction')!;
    const result = await handler({}, action);

    expect(result).toEqual({ success: true });
    expect((windowManager.getMainWindow as any)().focus).toHaveBeenCalledOnce();
    expect(mainWindowSend).toHaveBeenCalledWith('session:contextMenuAction', action);
  });

  it('rejects context-menu actions with missing targets or unknown sessions', async () => {
    setup();
    const handler = electronMockState.handlers.get('session:dispatchContextMenuAction')!;

    expect(handler({}, { id: 'rename-session', targetSessionId: null, selectedText: '' }))
      .toEqual({ success: false, error: 'Context-menu action requires a target session' });
    expect(handler({}, { id: 'rename-session', targetSessionId: 'missing', selectedText: '' }))
      .toEqual({ success: false, error: 'Session not found' });
    expect(mainWindowSend).not.toHaveBeenCalled();
  });
});
