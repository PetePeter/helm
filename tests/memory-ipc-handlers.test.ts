import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, Function>();
const senderWindow = { id: 1, isDestroyed: () => false };

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((channel: string, handler: Function) => handlers.set(channel, handler)) },
  BrowserWindow: { fromWebContents: vi.fn(() => senderWindow) },
  shell: { openPath: vi.fn() },
}));

import { setupMemoryHandlers } from '../src/electron/ipc/memory-handlers.js';
import { MemoryManager } from '../src/session/memory-manager.js';
import { NotePool } from '../src/session/plan-notes/note-pool.js';

describe('memory renderer IPC handlers', () => {
  beforeEach(async () => {
    handlers.clear();
    const { BrowserWindow } = await import('electron');
    vi.mocked(BrowserWindow.fromWebContents).mockReset().mockReturnValue(senderWindow as any);
  });

  it('answers list for the explicitly requested session, not whatever is active now', async () => {
    const ids = ['a1', 'b1'];
    const manager = new MemoryManager({ persist: () => {}, idFactory: () => ids.shift()! });
    manager.createForSession('projectA', { tldr: 'alpha', content: 'A body' });
    manager.createForSession('projectB', { tldr: 'beta', content: 'B body' });
    // The user switched to A after the pane for B dispatched its request.
    const sessionManager = {
      getActiveSession: () => ({ id: 'projectA' }),
      getSession: (id: string) => (['projectA', 'projectB'].includes(id) ? { id } : null),
    } as any;
    const windowManager = { getMainWindow: () => senderWindow, getSessionsInWindow: () => [] } as any;
    setupMemoryHandlers(manager, {} as any, sessionManager, windowManager, {} as any);

    const list = await handlers.get('memory:list')!({ sender: {} }, 'projectB');
    expect(list.map((item: { tldr: string }) => item.tldr)).toEqual(['beta']);
  });

  it('refuses a requested session a pinned window does not own', async () => {
    const manager = new MemoryManager({ persist: () => {} });
    const sessionManager = {
      getActiveSession: () => ({ id: 'projectA' }),
      getSession: (id: string) => ({ id }),
    } as any;
    const windowManager = {
      getMainWindow: () => ({ id: 99 }),
      getSessionsInWindow: () => ['projectA'],
    } as any;
    setupMemoryHandlers(manager, {} as any, sessionManager, windowManager, {} as any);

    expect(() => handlers.get('memory:list')!({ sender: {} }, 'projectB')).toThrow(/owning session window/i);
    expect(handlers.get('memory:list')!({ sender: {} }, 'projectA')).toEqual([]);
  });

  it('rejects a child window that has no server-side session binding', async () => {
    const manager = new MemoryManager({ persist: () => {} });
    const sessionManager = { getActiveSession: () => ({ id: 's1' }) } as any;
    const windowManager = { getMainWindow: () => senderWindow, getSessionsInWindow: () => [] } as any;
    setupMemoryHandlers(manager, {} as any, sessionManager, windowManager, {} as any);
    const { BrowserWindow } = await import('electron');
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ id: 2, isDestroyed: () => false } as any);

    expect(() => handlers.get('memory:list')!({ sender: {} })).toThrow(/owning session window/i);
  });

  it('lets the user open a stuck note again, only in the project of the session', async () => {
    const manager = new MemoryManager({
      persist: () => {},
      resolveSessionProject: (id) => `project of ${id}`,
      resolveSessionPlan: () => 'plan',
    });
    const pool = new NotePool(manager, () => ['mine'], (id) => id);
    const { id } = manager.createForSession('mine', { kind: 'question', tldr: 'why', content: 'body' });
    manager.changePool([id], (record) => { record.stuck = { by: 'mine', at: 1 }; record.emptyReturns = 3; });
    const sessionManager = { getActiveSession: () => null, getSession: (session: string) => ({ id: session }) } as any;
    const windowManager = { getMainWindow: () => senderWindow, getSessionsInWindow: () => [] } as any;
    setupMemoryHandlers(manager, {} as any, sessionManager, windowManager, {} as any, pool);
    const reopen = handlers.get('memory:reopen')!;

    expect(() => reopen({ sender: {} }, id, 'other')).toThrow(/not found/i);
    expect(() => pool.take('mine', id)).toThrow(/stuck/i);
    reopen({ sender: {} }, id, 'mine');
    expect(pool.take('mine', id)).toMatchObject({ taken: true });
  });

  it('puts a wrong note back only from its own project, and a look by the user is no read by the session', () => {
    const manager = new MemoryManager({
      persist: () => {},
      resolveSessionProject: (id) => `project of ${id}`,
      isProjectShared: () => true,
    });
    const { id } = manager.create({ tldr: 'old', content: 'body' });
    manager.changePool([id], (record) => { record.projectId = 'project of mine'; });
    manager.updateForSession('mine', id, { wrong: 'the setting is gone' });
    const sessionManager = { getActiveSession: () => null, getSession: (session: string) => ({ id: session }) } as any;
    const windowManager = { getMainWindow: () => senderWindow, getSessionsInWindow: () => [] } as any;
    setupMemoryHandlers(manager, {} as any, sessionManager, windowManager, {} as any);
    const call = (channel: string, session: string) => handlers.get(channel)!({ sender: {} }, id, session);

    expect(call('memory:get', 'other').wrong.reason).toBe('the setting is gone');
    expect(() => call('memory:put-back', 'other')).toThrow(/not found/i);
    expect(manager.getRecord(id)!.wrong).toBeDefined();
    call('memory:put-back', 'mine');
    expect(manager.getRecord(id)!.wrong).toBeUndefined();

    expect(call('memory:get', 'mine').lastAccessedAt).toEqual(expect.any(Number));
    expect(manager.shouldAskToSettle('mine', id)).toBe(true);
  });
});
