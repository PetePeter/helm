/**
 * Session mission statement — the TL;DR pinned above a session's terminal.
 *
 * Real SessionManager, real session-persistence (round-tripped through a unique
 * temp file so the shared vitest APPDATA is never touched) and the real
 * recycle-bin capture helper. The manager's own disk sink is replaced by an
 * in-memory fake for the same isolation reason.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionInfo } from '../src/types/session.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

let persisted: SessionInfo[] = [];
vi.mock('../src/session/persistence.js', () => ({
  saveSessions: (sessions: SessionInfo[]) => { persisted = sessions.map(s => ({ ...s })); },
  loadSessions: () => persisted.map(s => ({ ...s })),
}));

vi.mock('../src/session/recycle-bin-persistence.js', () => ({
  RECYCLE_BIN_WINDOW_MS: 30 * 24 * 60 * 60 * 1000,
  saveRecycleBin: () => {},
  loadRecycleBinState: () => ({ entries: [], pendingPurges: [] }),
}));

const { SessionManager } = await import('../src/session/manager.js');
const { saveSessions, loadSessions } = await import('../src/session/session-persistence.js');
const { RecycleBinManager, recordRemovedSession } = await import('../src/session/recycle-bin-manager.js');

function makeSession(patch: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 'sess-1',
    name: 'worker',
    cliType: 'claude-code',
    processId: 1,
    workingDir: 'X:/work',
    cliSessionName: 'a1b2c3d4-e5f6-7890-abcd-ef0123456789',
    ...patch,
  };
}

describe('SessionManager.setMission', () => {
  let manager: InstanceType<typeof SessionManager>;

  beforeEach(() => {
    persisted = [];
    manager = new SessionManager();
    manager.addSession(makeSession());
  });

  it('rejects text over 500 characters and leaves the existing mission unchanged', () => {
    manager.setMission('sess-1', 'keep me', 'user');
    const kept = { ...manager.getSession('sess-1')!.mission! };

    expect(() => manager.setMission('sess-1', 'x'.repeat(501), 'ai')).toThrow(/500/);
    expect(manager.getSession('sess-1')!.mission).toEqual(kept);
  });
});

describe('mission persistence', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'helm-mission-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('mission and missionBarHeight survive serialize → load', () => {
    const file = join(dir, 'sessions.yaml');
    const mission = { text: 'refactor the dock', setBy: 'user' as const, setAt: 1700000000000 };
    saveSessions([makeSession({ mission, missionBarHeight: 64 })], file);

    const [loaded] = loadSessions(file);
    expect(loaded.mission).toEqual(mission);
    expect(loaded.missionBarHeight).toBe(64);
  });

  it('a recycle-bin close → restore carries the mission and bar height back', () => {
    persisted = [];
    const manager = new SessionManager();
    const bin = new RecycleBinManager();
    manager.on('session:removed', (event) => recordRemovedSession(event, bin, () => {}));
    manager.addSession(makeSession());
    manager.setMission('sess-1', 'port the planner', 'ai');
    manager.setMissionBarHeight('sess-1', 80);
    const original = { ...manager.getSession('sess-1')!.mission! };

    manager.removeSession('sess-1');
    const entry = bin.list()[0];
    expect(entry.mission).toEqual(original);
    expect(entry.missionBarHeight).toBe(80);

    // Restore re-spawns under the original id, then re-applies the bin's fields.
    manager.addSession(makeSession());
    manager.restoreMission(entry.sessionId, entry.mission, entry.missionBarHeight);
    expect(manager.getSession('sess-1')!.mission).toEqual(original);
    expect(manager.getSession('sess-1')!.missionBarHeight).toBe(80);
  });
});
