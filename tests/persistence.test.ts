/**
 * Session persistence & crash recovery unit tests
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  saveSessions as persistSessions,
  loadSessions as loadPersistedSessions,
} from '../src/session/persistence.js';
import { SessionManager } from '../src/session/manager.js';
import type { SessionInfo } from '../src/types/session.js';
import * as fs from 'node:fs';
import * as YAML from 'yaml';

const sessionsFile = 'X:/test/profile-1/sessions.yaml';
const saveSessions = (sessions: SessionInfo[]) => persistSessions(sessions, sessionsFile);
const loadSessions = () => loadPersistedSessions(sessionsFile);

// Mock fs so we never touch the real filesystem
vi.mock('node:fs', () => ({
  readFileSync: vi.fn(),
  openSync: vi.fn(),
  writeSync: vi.fn(),
  fsyncSync: vi.fn(),
  closeSync: vi.fn(),
  renameSync: vi.fn(),
  unlinkSync: vi.fn(),
  existsSync: vi.fn(),
  mkdirSync: vi.fn(),
}));

// Mock logger to silence output during tests
vi.mock('../src/utils/logger.js', () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

const mockSession1: SessionInfo = {
  id: 'session-1',
  name: 'Claude Code 1',
  cliType: 'claude-code',
  processId: 1001,
};

const mockSession2: SessionInfo = {
  id: 'session-2',
  name: 'Copilot CLI 1',
  cliType: 'copilot-cli',
  processId: 1002,
};

describe('persistence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('saveSessions', () => {

    it('persists cliSessionName when present', () => {
      const sessionWithName: SessionInfo = {
        ...mockSession1,
        cliSessionName: 'hub-session-1',
      };
      saveSessions([sessionWithName]);

      const [, content] = (fs.writeSync as any).mock.calls[0];
      const parsed = YAML.parse(content);
      expect(parsed.sessions[0].cliSessionName).toBe('hub-session-1');
    });

    it('persists currentPlanId when present', () => {
      const sessionWithPlan: SessionInfo = {
        ...mockSession1,
        currentPlanId: 'plan-123',
      };
      saveSessions([sessionWithPlan]);

      const [, content] = (fs.writeSync as any).mock.calls[0];
      const parsed = YAML.parse(content);
      expect(parsed.sessions[0].currentPlanId).toBe('plan-123');
    });

    it('persists projectId when present', () => {
      const sessionWithProject: SessionInfo = {
        ...mockSession1,
        projectId: 'project-123',
      };
      saveSessions([sessionWithProject]);

      const [, content] = (fs.writeSync as any).mock.calls[0];
      const parsed = YAML.parse(content);
      expect(parsed.sessions[0].projectId).toBe('project-123');
    });

    it('persists projectPath when present', () => {
      const sessionWithProjectPath: SessionInfo = {
        ...mockSession1,
        projectPath: 'X:\\coding\\repo-a',
      };
      saveSessions([sessionWithProjectPath]);

      const [, content] = (fs.writeSync as any).mock.calls[0];
      const parsed = YAML.parse(content);
      expect(parsed.sessions[0].projectPath).toBe('X:\\coding\\repo-a');
    });

    it('persists createdAt and lastActiveAt when present (epoch ms)', () => {
      saveSessions([{ ...mockSession1, createdAt: 1700000000000, lastActiveAt: 1700000123456 }]);

      const [, content] = (fs.writeSync as any).mock.calls[0];
      const parsed = YAML.parse(content);
      expect(parsed.sessions[0].createdAt).toBe(1700000000000);
      expect(parsed.sessions[0].lastActiveAt).toBe(1700000123456);
    });

    it('persists createdByPeerId so a fleet-created session stays marked across restarts', () => {
      saveSessions([{ ...mockSession1, createdByPeerId: 'desktop-b' }]);

      const [, content] = (fs.writeSync as any).mock.calls[0];
      const parsed = YAML.parse(content);
      expect(parsed.sessions[0].createdByPeerId).toBe('desktop-b');
    });

    it('never persists a Remote view — it would be resume-spawned locally on restart', () => {
      saveSessions([mockSession1, { ...mockSession2, remote: { peerId: 'desktop-b', sessionId: 'h1' } }]);

      const [, content] = (fs.writeSync as any).mock.calls[0];
      const parsed = YAML.parse(content);
      expect(parsed.sessions.map((s: { id: string }) => s.id)).toEqual([mockSession1.id]);
    });

    it('persists createdByMobileDeviceId so a phone still owns its session after a restart', () => {
      saveSessions([{ ...mockSession1, createdByMobileDeviceId: 'device-7' }]);

      const [, content] = (fs.writeSync as any).mock.calls[0];
      const parsed = YAML.parse(content);
      expect(parsed.sessions[0].createdByMobileDeviceId).toBe('device-7');
    });

    it('never persists the removed G8 per-session loopDriving key, stale or not (G10)', () => {
      const stale = { ...mockSession1, loopDriving: true, loopContinues: 3 } as unknown as SessionInfo;
      saveSessions([stale]);

      const [, content] = (fs.writeSync as any).mock.calls[0];
      const parsed = YAML.parse(content);
      expect(parsed.sessions[0]).not.toHaveProperty('loopDriving');
      expect(parsed.sessions[0]).not.toHaveProperty('loopContinues');
    });
  });

  describe('loadSessions', () => {

    it('returns empty array when file is corrupt', () => {
      (fs.existsSync as any).mockReturnValue(true);
      (fs.readFileSync as any).mockImplementation(() => {
        throw new Error('bad encoding');
      });

      expect(loadSessions()).toEqual([]);
    });

    it('round-trips hookStall through a save/load cycle', () => {
      (fs.existsSync as any).mockReturnValue(true);
      (fs.readFileSync as any).mockReturnValue(
        YAML.stringify({ sessions: [{ ...mockSession1, hookStall: { at: 1700000123456, reason: 'usage limit' } }] })
      );

      const result = loadSessions();
      expect(result[0].hookStall).toEqual({ at: 1700000123456, reason: 'usage limit' });
    });

    it('drops a malformed hookStall instead of hydrating a bogus shape', () => {
      (fs.existsSync as any).mockReturnValue(true);
      (fs.readFileSync as any).mockReturnValue(
        YAML.stringify({ sessions: [{ ...mockSession1, hookStall: { at: 'soon' } }] })
      );

      const result = loadSessions();
      expect(result[0].hookStall).toBeUndefined();
    });

    it('loads a record carrying the removed loopDriving key without error, dropping the value (G10)', () => {
      (fs.existsSync as any).mockReturnValue(true);
      (fs.readFileSync as any).mockReturnValue(
        YAML.stringify({ sessions: [{ ...mockSession1, loopDriving: true }] })
      );

      const result = loadSessions();
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('session-1');
      // A stale key in old data is not an error — and not a consent surface.
      expect(result[0]).not.toHaveProperty('loopDriving');
    });
  });
});

describe('SessionManager persistence integration', () => {
  let manager: SessionManager;

  beforeEach(() => {
    vi.clearAllMocks();
    manager = new SessionManager({ userProfileId: '1', sessionsFile });
  });

  it('persists after addSession', () => {
    manager.addSession(mockSession1);

    // saveSessions is called, which calls writeSync
    expect(fs.writeSync).toHaveBeenCalled();
  });

  it('preserves persisted createdAt/lastActiveAt on restore (does not overwrite)', () => {
    (fs.existsSync as any).mockReturnValue(true);
    (fs.readFileSync as any).mockReturnValue(
      YAML.stringify({ sessions: [{ ...mockSession1, createdAt: 111, lastActiveAt: 222 }] })
    );

    manager.restoreSessions();

    const stored = manager.getSession(mockSession1.id)!;
    expect(stored.createdAt).toBe(111);
    expect(stored.lastActiveAt).toBe(222);
  });

  it('persists after removeSession', () => {
    manager.addSession(mockSession1);
    manager.addSession(mockSession2);
    vi.clearAllMocks();

    manager.removeSession(mockSession1.id);

    expect(fs.writeSync).toHaveBeenCalled();
  });

  it('restoreSessions loads and adds sessions from disk', () => {
    (fs.existsSync as any).mockReturnValue(true);
    (fs.readFileSync as any).mockReturnValue(
      YAML.stringify({ sessions: [mockSession1, mockSession2] })
    );

    const restored = manager.restoreSessions();

    expect(restored).toHaveLength(2);
    expect(manager.getSessionCount()).toBe(2);
    expect(manager.getSession(mockSession1.id)).toMatchObject({ id: 'session-1' });
    expect(manager.getSession(mockSession2.id)).toMatchObject({ id: 'session-2' });
  });

  it('restoreSessions skips sessions that already exist', () => {
    manager.addSession(mockSession1);
    (fs.existsSync as any).mockReturnValue(true);
    (fs.readFileSync as any).mockReturnValue(
      YAML.stringify({ sessions: [mockSession1, mockSession2] })
    );

    manager.restoreSessions();

    expect(manager.getSessionCount()).toBe(2);
  });

  it('rename + persist + restore round-trips the custom name', () => {
    manager.addSession(mockSession1);
    manager.renameSession(mockSession1.id, 'Renamed Session');

    // Capture what was written to disk
    const lastWrite = (fs.writeSync as any).mock.calls.at(-1);
    const savedYaml = YAML.parse(lastWrite[1]);
    expect(savedYaml.sessions[0].name).toBe('Renamed Session');

    // Simulate reload from disk
    const manager2 = new SessionManager({ userProfileId: '1', sessionsFile });
    (fs.existsSync as any).mockReturnValue(true);
    (fs.readFileSync as any).mockReturnValue(lastWrite[1]);
    manager2.restoreSessions();

    expect(manager2.getSession(mockSession1.id)?.name).toBe('Renamed Session');
  });
});

