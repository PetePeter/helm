/**
 * Regression: every activity transition used to rewrite sessions.yaml
 * synchronously, so save cost grew with session count × transition rate.
 * updateSession now coalesces writes into one per window; structural
 * changes (add/remove) and shutdown flush still write immediately.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager, PERSIST_COALESCE_MS } from '../src/session/manager.js';
import { loadSessions } from '../src/session/session-persistence.js';
import type { SessionInfo } from '../src/types/session.js';

function session(id: string): SessionInfo {
  return { id, name: id, cliType: 'claude-code', processId: 1, workingDir: 'C:/work' } as SessionInfo;
}

describe('SessionManager persistence coalescing', () => {
  let dir: string;
  let file: string;
  let manager: SessionManager;

  beforeEach(() => {
    vi.useFakeTimers();
    dir = mkdtempSync(join(tmpdir(), 'helm-persist-'));
    file = join(dir, 'sessions.yaml');
    manager = new SessionManager({ userProfileId: '1', sessionsFile: file });
    manager.addSession(session('a'));
  });

  afterEach(() => {
    manager.flushPersist();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  const savedLastActive = () => loadSessions(file, '1').find(s => s.id === 'a')?.lastActiveAt;

  it('writes a burst of updates once, after the coalesce window', () => {
    const before = readFileSync(file, 'utf8');
    for (let i = 1; i <= 50; i++) manager.updateSession('a', { lastActiveAt: i });

    expect(readFileSync(file, 'utf8')).toBe(before);
    vi.advanceTimersByTime(PERSIST_COALESCE_MS);
    expect(savedLastActive()).toBe(50);
  });

  it('still emits session:updated immediately for every update', () => {
    const seen: number[] = [];
    manager.on('session:updated', e => seen.push(e.lastActiveAt));
    manager.updateSession('a', { lastActiveAt: 1 });
    manager.updateSession('a', { lastActiveAt: 2 });
    expect(seen).toEqual([1, 2]);
  });

  it('flushPersist writes pending updates so they survive a restart', () => {
    manager.updateSession('a', { lastActiveAt: 42 });
    manager.flushPersist();

    const restarted = new SessionManager({ userProfileId: '1', sessionsFile: file });
    expect(restarted.restoreSessions().find(s => s.id === 'a')?.lastActiveAt).toBe(42);
  });

  it('a structural change writes immediately including pending updates', () => {
    manager.updateSession('a', { lastActiveAt: 7 });
    manager.addSession(session('b'));
    expect(savedLastActive()).toBe(7);
    expect(loadSessions(file, '1').map(s => s.id).sort()).toEqual(['a', 'b']);
  });

  it('flushPersist is a no-op when nothing is pending', () => {
    rmSync(file);
    manager.flushPersist();
    expect(existsSync(file)).toBe(false);
  });
});
