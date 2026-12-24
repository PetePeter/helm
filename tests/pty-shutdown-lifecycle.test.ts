/**
 * Regression: app shutdown must not look like deliberate session closure.
 *
 * cleanup() kills every PTY, and node-pty delivers its exit callback
 * asynchronously — so the 'exit' listeners were still firing during quit and
 * force-removing sessions, which persisted the removal and pushed live work
 * into the recycle bin. Shutdown latches a flag that suppresses the 'exit'
 * event for every listener (sessions, recycle bin, scheduled tasks), while
 * ordinary exits outside shutdown still notify.
 */

import { EventEmitter } from 'node:events';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { PtyManager } from '../src/session/pty-manager.js';
import type { PtyProcess, PtyFactory } from '../src/session/pty-manager.js';
import { SessionManager } from '../src/session/manager.js';
import { ProjectStore } from '../src/session/project-store.js';
import { StateDetector } from '../src/session/state-detector.js';
import { PipelineQueue } from '../src/session/pipeline-queue.js';
import { WindowManager } from '../src/electron/window-manager.js';
import { setupPtyHandlers } from '../src/electron/ipc/pty-handlers.js';
import { makeTempRoot } from './helpers/temp-root.js';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() }, BrowserWindow: class {} }));

function createMockPty(): { pty: PtyProcess; triggerExit: (code: number) => void } {
  let exitCallback: ((exit: { exitCode: number }) => void) | undefined;
  const pty: PtyProcess = {
    pid: 1,
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    onData: () => {},
    onExit: (cb) => { exitCallback = cb as (exit: { exitCode: number }) => void; },
  };
  return { pty, triggerExit: (code) => exitCallback?.({ exitCode: code }) };
}

function managerWith(mockPty: PtyProcess): PtyManager {
  const factory: PtyFactory = { spawn: vi.fn().mockReturnValue(mockPty) };
  return new PtyManager(factory);
}

describe('PtyManager shutdown lifecycle', () => {

  it('suppresses exit events once shutdown has begun', () => {
    const mock = createMockPty();
    const manager = managerWith(mock.pty);
    const onExit = vi.fn();
    manager.on('exit', onExit);

    manager.spawn({ sessionId: 's1', command: 'echo' });
    manager.beginShutdown();
    manager.killAll();
    // node-pty delivers onExit asynchronously, after killAll has returned.
    mock.triggerExit(0);

    expect(onExit).not.toHaveBeenCalled();
    expect(manager.isShuttingDown()).toBe(true);
  });

  it('still releases PTY bookkeeping for an exit during shutdown', () => {
    const mock = createMockPty();
    const manager = managerWith(mock.pty);

    manager.spawn({ sessionId: 's1', command: 'echo' });
    manager.beginShutdown();
    mock.triggerExit(0);

    expect(manager.has('s1')).toBe(false);
  });
});

/**
 * P-3221: Helm quit while its shells were still exiting, and node-pty crashed it: an exit was reported
 * while Node shut down, or two exits touched node-pty's list at once.
 */
describe('killAll waits for the terminals', () => {
  const EXIT_MS = 50;
  let closed: Array<{ id: number; at: number }>;
  let exited: number[];
  let start: number;

  /** Shells that report their exit EXIT_MS after the close; the ones in `hanging` never do. */
  function shells(hanging: number[] = []): PtyManager {
    let count = 0;
    return new PtyManager({ spawn: () => {
      const id = ++count;
      let exit: ((event: { exitCode: number }) => void) | undefined;
      return {
        pid: id, write: () => {}, resize: () => {}, onData: () => {},
        onExit: (callback) => { exit = callback; },
        kill: () => {
          closed.push({ id, at: Date.now() - start });
          if (!hanging.includes(id)) setTimeout(() => { exited.push(id); exit?.({ exitCode: 0 }); }, EXIT_MS);
        },
      };
    } });
  }
  const open = (manager: PtyManager, count: number) => {
    for (let i = 1; i <= count; i++) manager.spawn({ sessionId: `s${i}`, command: 'cli' });
  };
  /** Quits and gives back how long killAll took. */
  const quit = async (manager: PtyManager): Promise<number> => {
    start = Date.now();
    let took = -1;
    manager.beginShutdown();
    void manager.killAll().then(() => { took = Date.now() - start; });
    await vi.advanceTimersByTimeAsync(10_000);
    return took;
  };

  beforeEach(() => { vi.useFakeTimers(); closed = []; exited = []; start = Date.now(); });
  afterEach(() => { vi.useRealTimers(); });

  it('closes one after the exit of another and is done at the last exit', async () => {
    const manager = shells();
    open(manager, 3);

    expect(await quit(manager)).toBe(3 * EXIT_MS);

    expect(closed).toEqual([{ id: 1, at: 0 }, { id: 2, at: EXIT_MS }, { id: 3, at: 2 * EXIT_MS }]);
    expect(exited).toEqual([1, 2, 3]);
  });

  it('a hanging terminal delays the others briefly and the quit by the limit only', async () => {
    const manager = shells([1]);
    open(manager, 3);

    expect(await quit(manager)).toBe(3_000);

    expect(closed.map(({ id }) => id)).toEqual([1, 2, 3]);
    expect(closed[1].at).toBeLessThanOrEqual(250);
    expect(exited).toEqual([2, 3]);
  });

  it('keeps the one limit with 40 hanging terminals, each closed once with time left to exit', async () => {
    const manager = shells(Array.from({ length: 40 }, (_, i) => i + 1));
    open(manager, 40);

    expect(await quit(manager)).toBe(3_000);

    expect(new Set(closed.map(({ id }) => id)).size).toBe(40);
    expect(closed).toHaveLength(40);
    expect(Math.max(...closed.map(({ at }) => at))).toBeLessThanOrEqual(2_000);
  });

  it('waits for a session closed just before the quit, without closing it again', async () => {
    const manager = shells();
    open(manager, 1);
    manager.kill('s1');

    expect(await quit(manager)).toBe(EXIT_MS);

    expect(closed).toHaveLength(1);
    expect(exited).toEqual([1]);
  });

  it('waits for the real end of a shell whose exit node-pty reported too early', async () => {
    // A CLI that ignores the close: node-pty's pipe closes and it reports an exit without a code.
    const agent: { exitCode?: number } = {};
    let exit: ((event: { exitCode: number }) => void) | undefined;
    const stubborn = {
      pid: 1, _agent: agent, write: () => {}, resize: () => {}, onData: () => {},
      onExit: (callback: typeof exit) => { exit = callback; },
      kill: () => {
        setTimeout(() => exit?.({ exitCode: undefined as never }), 1_000);
        setTimeout(() => { agent.exitCode = 1; }, 1_500);
      },
    };
    const manager = new PtyManager({ spawn: () => stubborn as unknown as PtyProcess });
    open(manager, 1);

    expect(await quit(manager)).toBe(1_500);
  });

  it('leaves the saved sessions as they were, though the exits arrive while Helm still runs', async () => {
    const root = makeTempRoot('quit-sessions-');
    try {
      const file = join(root, 'sessions.yaml');
      const projectStore = new ProjectStore();
      projectStore.resolveForPath(root);
      const sessions = new SessionManager({ userProfileId: '1', sessionsFile: file, projectStore });
      const manager = shells();
      const detector = new StateDetector();
      const notifications = Object.assign(new EventEmitter(), { notifyLlmDirected: vi.fn(), removeSession: vi.fn() });
      setupPtyHandlers(manager, detector, sessions, new PipelineQueue(), new WindowManager(), undefined, notifications as never);
      const removed = vi.fn();
      sessions.on('session:removed', removed);
      const respawn = vi.fn(() => true);
      for (const id of ['s1', 's2']) {
        sessions.addSession({ id, name: id, cliType: 'mock', processId: 1, workingDir: root } as never);
        manager.spawn({ sessionId: id, command: 'cli', cwd: root });
        manager.interceptExit(id, respawn);
      }
      sessions.flushPersist();
      const before = readFileSync(file, 'utf8');
      expect(before).toContain('s2');

      await quit(manager);
      sessions.flushPersist();

      expect(exited).toEqual([1, 2]);
      expect(readFileSync(file, 'utf8')).toBe(before);
      for (const reaction of [removed, respawn, notifications.notifyLlmDirected, notifications.removeSession]) expect(reaction).not.toHaveBeenCalled();
      detector.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.runIf(process.platform === 'win32')('killAll with real terminals', () => {
  it('is done only when node-pty has reported every exit', async () => {
    const manager = new PtyManager();
    const exits: number[] = [];
    for (const id of ['s1', 's2', 's3']) {
      const output = new Promise<void>(resolve => { manager.on('data', from => { if (from === id) resolve(); }); });
      manager.spawn({ sessionId: id }).onExit(({ exitCode }) => exits.push(exitCode));
      await output;
    }

    manager.beginShutdown();
    await manager.killAll();

    expect(exits).toHaveLength(3);
  }, 30_000);
});
