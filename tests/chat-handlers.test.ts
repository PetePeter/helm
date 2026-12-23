import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));

import { ipcMain } from 'electron';
import type { ChatOutboundMessage } from '../src/session/chat/chat-bridge.js';
import { setupChatHandlers } from '../src/electron/ipc/chat-handlers.js';

function registeredHandler(channel: string): (...args: any[]) => Promise<any> | any {
  const registration = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === channel);
  if (!registration) throw new Error(`No handler registered for ${channel}`);
  return registration[1] as (...args: any[]) => Promise<any> | any;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('desktop Chat IPC', () => {
  beforeEach(() => vi.mocked(ipcMain.handle).mockClear());

  it('loads journal history for any session id', () => {
    const workerHistory = [{ seq: 3, record: { sessionId: 'worker', sessionName: 'Worker', text: 'reply', at: 123 } }];
    const history = vi.fn((sessionId: string) => sessionId === 'worker' ? workerHistory : []);
    setupChatHandlers({
      history,
      deliver: vi.fn(),
      fanOut: vi.fn(),
    });

    expect(registeredHandler('chat:history')({}, 'worker')).toBe(workerHistory);
    expect(history).toHaveBeenCalledWith('worker');
    expect(registeredHandler('chat:history')({}, '')).toEqual([]);
  });

  it('mirrors a desktop turn only after session delivery succeeds', async () => {
    const deliver = vi.fn().mockRejectedValue(new Error('session PTY is not running'));
    const fanOut = vi.fn();
    setupChatHandlers({ history: () => [], deliver, fanOut });

    const result = await registeredHandler('chat:send')({}, { sessionId: 'worker', text: 'hello' });

    expect(result).toEqual({ ok: false, error: 'session PTY is not running' });
    expect(fanOut).not.toHaveBeenCalled();
  });

  it('fans out one desktop-origin turn after successful delivery', async () => {
    const deliver = vi.fn().mockResolvedValue(undefined);
    const fanOut = vi.fn().mockResolvedValue([]);
    setupChatHandlers({ history: () => [], deliver, fanOut });

    const result = await registeredHandler('chat:send')({}, {
      sessionId: 'worker', text: 'hello', filePath: 'C:\\tmp\\note.txt',
    });

    expect(result).toEqual({ ok: true });
    expect(deliver).toHaveBeenCalledWith({ sessionId: 'worker', text: 'hello', filePath: 'C:\\tmp\\note.txt' });
    await vi.waitFor(() => expect(fanOut).toHaveBeenCalledTimes(1));
    expect(fanOut).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'worker',
      text: 'hello',
      filePath: 'C:\\tmp\\note.txt',
      source: 'desktop',
      originId: expect.stringMatching(/^desktop:/),
    }));
  });

  it('returns after session delivery while a mirror is still pending', async () => {
    const finishMirror = deferred<unknown>();
    const fanOut = vi.fn(() => finishMirror.promise);
    setupChatHandlers({ history: () => [], deliver: vi.fn().mockResolvedValue(undefined), fanOut });

    const result = await registeredHandler('chat:send')({}, { sessionId: 'worker', text: 'hello' });

    expect(result).toEqual({ ok: true });
    await vi.waitFor(() => expect(fanOut).toHaveBeenCalledTimes(1));
    finishMirror.resolve([]);
  });

  it('keeps per-session mirrors ordered and continues after a mirror error', async () => {
    const finishFirstMirror = deferred<unknown>();
    const mirrored: string[] = [];
    const fanOut = vi.fn(async (message: Pick<ChatOutboundMessage, 'sessionId' | 'text'>) => {
      mirrored.push(message.text);
      if (message.text === 'first') {
        await finishFirstMirror.promise;
        throw new Error('surface unavailable');
      }
      return [];
    });
    setupChatHandlers({ history: () => [], deliver: vi.fn().mockResolvedValue(undefined), fanOut });
    const handler = registeredHandler('chat:send');

    await expect(handler({}, { sessionId: 'worker', text: 'first' })).resolves.toEqual({ ok: true });
    await vi.waitFor(() => expect(mirrored).toEqual(['first']));
    await expect(handler({}, { sessionId: 'worker', text: 'second' })).resolves.toEqual({ ok: true });
    await Promise.resolve();
    expect(mirrored).toEqual(['first']);

    finishFirstMirror.resolve([]);
    await vi.waitFor(() => expect(mirrored).toEqual(['first', 'second']));
  });

  it('lets another session mirror while one session mirror is hung', async () => {
    const finishHungMirror = deferred<unknown>();
    const mirrored: string[] = [];
    const fanOut = vi.fn((message: Pick<ChatOutboundMessage, 'sessionId'>) => {
      mirrored.push(message.sessionId);
      return message.sessionId === 'one' ? finishHungMirror.promise : Promise.resolve([]);
    });
    setupChatHandlers({ history: () => [], deliver: vi.fn().mockResolvedValue(undefined), fanOut });
    const handler = registeredHandler('chat:send');

    try {
      await expect(handler({}, { sessionId: 'one', text: 'held mirror' })).resolves.toEqual({ ok: true });
      await vi.waitFor(() => expect(mirrored).toEqual(['one']));
      await expect(handler({}, { sessionId: 'two', text: 'independent mirror' })).resolves.toEqual({ ok: true });
      await vi.waitFor(() => expect(mirrored).toEqual(['one', 'two']));
    } finally {
      finishHungMirror.resolve([]);
    }
  });
});
