/**
 * Comprehensive unit tests for NotificationManager.notifyLlmDirected().
 *
 * Covers all delivery branches:
 * Covers locked, hidden, background, focused, and remote-session routing.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NotificationManager } from '../src/session/notification-manager.js';
import type { SessionManager } from '../src/session/manager.js';
import type { WindowManager } from '../src/electron/window-manager.js';

// Mock electron before any imports
const electronMockState = vi.hoisted(() => {
  const getAllWindowsMock = vi.fn();
  return { getAllWindowsMock };
});

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: electronMockState.getAllWindowsMock,
  },
  Notification: class MockNotification {
    constructor(private options: any) {}
    on = vi.fn();
    show = vi.fn();
  },
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

function createMockWindowManager(): WindowManager {
  return {
    getMainWindow: vi.fn(),
    getWindowForSession: vi.fn(),
    getWindowIdForSession: vi.fn(),
    getWindow: vi.fn(),
    unassignSession: vi.fn(),
    unregisterWindow: vi.fn(),
    registerWindow: vi.fn(),
    assignSessionToWindow: vi.fn(),
    focusWindowForSession: vi.fn(),
  } as unknown as WindowManager;
}

function createMockSessionManager(): SessionManager {
  return {
    getSession: vi.fn(),
    removeSession: vi.fn(),
    getAllSessions: vi.fn(),
    setActiveSession: vi.fn(),
    getActiveSession: vi.fn(),
    renameSession: vi.fn(),
    hasSession: vi.fn(),
    updateSession: vi.fn(),
  } as unknown as SessionManager;
}

describe('NotificationManager.notifyLlmDirected()', () => {
  let notificationManager: NotificationManager;
  let windowManager: WindowManager;
  let sessionManager: SessionManager;
  let screenLockChecker: ReturnType<typeof vi.fn>;
  let activeSessionIdGetter: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    electronMockState.getAllWindowsMock.mockClear();
    electronMockState.getAllWindowsMock.mockReturnValue([]);
    windowManager = createMockWindowManager();
    sessionManager = createMockSessionManager();

    notificationManager = new NotificationManager(windowManager, sessionManager);

    screenLockChecker = vi.fn(() => false);
    activeSessionIdGetter = vi.fn(() => null);

    notificationManager.setScreenLockChecker(screenLockChecker);
    notificationManager.setActiveSessionIdGetter(activeSessionIdGetter);
  });

  describe('Screen locked', () => {
    beforeEach(() => {
      screenLockChecker.mockReturnValue(true);
    });

    it('returns none without checking desktop windows', () => {
      const result = notificationManager.notifyLlmDirected('sess-1', 'Title', 'Content');
      expect(result).toBe('none');
      expect(electronMockState.getAllWindowsMock).not.toHaveBeenCalled();
    });
  });

  describe('4. App Hidden/Minimised', () => {
    beforeEach(() => {
      screenLockChecker.mockReturnValue(false);
      electronMockState.getAllWindowsMock.mockReturnValue([]);
    });

    it('calls showNotification when app is hidden', () => {
      const showNotificationSpy = vi.spyOn(notificationManager as any, 'showNotification');

      notificationManager.notifyLlmDirected('sess-1', 'My Title', 'My Content');

      expect(showNotificationSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'My Title',
          body: 'My Content',
        }),
        'sess-1',
      );
    });
  });

  describe('5. App Visible + Active Session', () => {
    let mockWindow: any;

    beforeEach(() => {
      screenLockChecker.mockReturnValue(false);
      mockWindow = {
        isFocused: vi.fn(() => true),
        isDestroyed: vi.fn(() => false),
        isVisible: vi.fn(() => true),
        webContents: { send: vi.fn() },
      };
      electronMockState.getAllWindowsMock.mockReturnValue([mockWindow]);
      activeSessionIdGetter.mockReturnValue('sess-1');
    });

    it('still sends IPC so the in-app notification list can persist it', () => {
      notificationManager.notifyLlmDirected('sess-1', 'Title', 'Content');
      expect(mockWindow.webContents.send).toHaveBeenCalledWith(
        'notification:llmNotify',
        {
          sessionId: 'sess-1',
          title: 'Title',
          content: 'Content',
        },
      );
    });
  });

  describe('6. App Visible + Different Session', () => {
    let mockWindow: any;

    beforeEach(() => {
      screenLockChecker.mockReturnValue(false);
      mockWindow = {
        isFocused: vi.fn(() => true),
        isDestroyed: vi.fn(() => false),
        isVisible: vi.fn(() => true),
        webContents: { send: vi.fn() },
      };
      electronMockState.getAllWindowsMock.mockReturnValue([mockWindow]);
      activeSessionIdGetter.mockReturnValue('sess-1');
    });

    it('includes correct sessionId, title, and content in IPC payload', () => {
      notificationManager.notifyLlmDirected('sess-2', 'My Title', 'My Content');

      expect(mockWindow.webContents.send).toHaveBeenCalledWith(
        'notification:llmNotify',
        {
          sessionId: 'sess-2',
          title: 'My Title',
          content: 'My Content',
        },
      );
    });
  });

  describe('Session interaction channel affinity', () => {
    it('routes a remote session through the remaining desktop route', () => {
      screenLockChecker.mockReturnValue(false);
      const mockWindow = {
        isFocused: vi.fn(() => true),
        isDestroyed: vi.fn(() => false),
        isVisible: vi.fn(() => true),
        webContents: { send: vi.fn() },
      };
      electronMockState.getAllWindowsMock.mockReturnValue([mockWindow]);
      activeSessionIdGetter.mockReturnValue(null);
      (sessionManager.getSession as ReturnType<typeof vi.fn>).mockReturnValue({
        id: 'sess-tg', interactionChannel: 'remote',
      });

      const result = notificationManager.notifyLlmDirected('sess-tg', 'Title', 'Content');

      expect(result).toBe('bubble');
      expect(mockWindow.webContents.send).toHaveBeenCalledWith('notification:llmNotify', {
        sessionId: 'sess-tg', title: 'Title', content: 'Content',
      });
    });

    it('routes a remote session through normal routing when the app is visible', () => {
      screenLockChecker.mockReturnValue(false);
      const mockWindow = {
        isFocused: vi.fn(() => true),
        isDestroyed: vi.fn(() => false),
        isVisible: vi.fn(() => true),
        webContents: { send: vi.fn() },
      };
      electronMockState.getAllWindowsMock.mockReturnValue([mockWindow]);
      activeSessionIdGetter.mockReturnValue('other-session');
      (sessionManager.getSession as ReturnType<typeof vi.fn>).mockReturnValue({
        id: 'sess-tg', interactionChannel: 'remote',
      });

      const result = notificationManager.notifyLlmDirected('sess-tg', 'Title', 'Content');

      expect(result).toBe('bubble');
    });
  });
});

describe('NotificationManager.flashAttention()', () => {
  let notificationManager: NotificationManager;
  let windowManager: WindowManager;
  let sessionManager: SessionManager;

  beforeEach(() => {
    electronMockState.getAllWindowsMock.mockClear();
    windowManager = createMockWindowManager();
    sessionManager = createMockSessionManager();
    notificationManager = new NotificationManager(windowManager, sessionManager);
  });

  it('broadcasts session:flashAttention to every live window', () => {
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockReturnValue({ id: 'sess-1' });
    const window1: any = { isDestroyed: vi.fn(() => false), webContents: { send: vi.fn() } };
    const window2: any = { isDestroyed: vi.fn(() => false), webContents: { send: vi.fn() } };
    const destroyed: any = { isDestroyed: vi.fn(() => true), webContents: { send: vi.fn() } };
    electronMockState.getAllWindowsMock.mockReturnValue([window1, window2, destroyed]);

    const result = notificationManager.flashAttention('sess-1');

    expect(result).toEqual({ flashed: true });
    const expectedPayload = { sessionId: 'sess-1' };
    expect(window1.webContents.send).toHaveBeenCalledWith('session:flashAttention', expectedPayload);
    expect(window2.webContents.send).toHaveBeenCalledWith('session:flashAttention', expectedPayload);
    expect(destroyed.webContents.send).not.toHaveBeenCalled();
  });
});

/**
 * The phone is an ADDITIONAL surface, never an alternative one.
 *
 * Phone delivery remains independent from desktop routing, including when the
 * desktop is locked or focused on the notified session.
 */
describe('NotificationManager fan-out to a paired phone', () => {
  let notificationManager: NotificationManager;
  let sessionManager: SessionManager;
  let mobile: { notified: ReturnType<typeof vi.fn>; flashed: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    electronMockState.getAllWindowsMock.mockClear();
    electronMockState.getAllWindowsMock.mockReturnValue([]);
    sessionManager = createMockSessionManager();
    notificationManager = new NotificationManager(createMockWindowManager(), sessionManager);
    mobile = { notified: vi.fn(), flashed: vi.fn() };
    notificationManager.setMobileNotifier(mobile);
  });

  it('tells the phone about a notify_user whatever the desktop did with it', () => {
    notificationManager.setScreenLockChecker(() => true);

    const route = notificationManager.notifyLlmDirected('sess-1', 'Title', 'Content');

    expect(mobile.notified).toHaveBeenCalledWith('sess-1', 'Title', 'Content');
    expect(route).toBe('none');
  });

  it('does not flash a phone about a session that does not exist', () => {
    (sessionManager.getSession as ReturnType<typeof vi.fn>).mockReturnValue(undefined);

    notificationManager.flashAttention('gone');

    expect(mobile.flashed).not.toHaveBeenCalled();
  });
});
