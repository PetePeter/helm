import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { handlers, warn } = vi.hoisted(() => ({
  handlers: new Map<string, (event: { sender: { id: number } }, ...args: unknown[]) => unknown>(),
  warn: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: never) => { handlers.set(channel, handler); } },
}));
vi.mock('../src/utils/logger.js', () => ({ logger: { warn, info: vi.fn() } }));

import { setupPushHeartbeatHandlers } from '../src/electron/ipc/push-heartbeat-handlers.js';

const MAIN = { sender: { id: 7 } };
const OTHER = { sender: { id: 8 } };

describe('push heartbeat handlers', () => {
  const flags = { destroyed: false, visible: true, minimized: false, loading: false, crashed: false };
  const send = vi.fn();
  const pageEvents = new Map<string, () => void>();
  const window = {
    isDestroyed: () => flags.destroyed,
    isVisible: () => flags.visible,
    isMinimized: () => flags.minimized,
    webContents: { id: 7, send, on: (name: string, listener: () => void) => { pageEvents.set(name, listener); }, isLoadingMainFrame: () => flags.loading, isCrashed: () => flags.crashed },
  };
  let cleanup: () => void;
  const call = (channel: string, event: typeof MAIN, ...args: unknown[]) => handlers.get(channel)!(event, ...args);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    Object.assign(flags, { destroyed: false, visible: true, minimized: false, loading: false, crashed: false });
    cleanup = setupPushHeartbeatHandlers({ getMainWindow: () => window as never });
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it('tells the main window its pushes are late, and in time again after it confirms a fresh beat', () => {
    expect(call('push-heartbeat:status', MAIN)).toMatchObject({ late: false });
    vi.advanceTimersByTime(5 * 60_000);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(call('push-heartbeat:status', MAIN)).toMatchObject({ late: true });

    const [channel, sentAt] = send.mock.lastCall!;
    expect(channel).toBe('push-heartbeat:beat');
    call('push-heartbeat:confirm', OTHER, sentAt);
    expect(call('push-heartbeat:status', MAIN)).toMatchObject({ late: true });
    call('push-heartbeat:confirm', MAIN, sentAt);
    expect(call('push-heartbeat:status', MAIN)).toMatchObject({ late: false });
  });

  it.each(['did-navigate', 'render-process-gone'])('waits for a new page to listen after %s', (event) => {
    call('push-heartbeat:status', MAIN);
    vi.advanceTimersByTime(60_000);
    pageEvents.get(event)!();
    vi.advanceTimersByTime(10 * 60_000);
    expect(warn).not.toHaveBeenCalled();
    call('push-heartbeat:status', MAIN);
    vi.advanceTimersByTime(2 * 60_000);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['hidden', { visible: false }],
    ['minimised', { minimized: true }],
    ['loading', { loading: true }],
    ['crashed', { crashed: true }],
    ['closed', { destroyed: true }],
  ])('does not warn about a %s window', (_name, change) => {
    call('push-heartbeat:status', MAIN);
    Object.assign(flags, change);
    vi.advanceTimersByTime(30 * 60_000);
    expect(warn).not.toHaveBeenCalled();
  });
});
