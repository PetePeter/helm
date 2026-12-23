/**
 * Session manager unit tests
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { SessionManager } from '../src/session/manager.js';
import type { SessionInfo } from '../src/types/session.js';

describe('SessionManager', () => {
  let manager: SessionManager;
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

  const mockSession3: SessionInfo = {
    id: 'session-3',
    name: 'Claude Code 2',
    cliType: 'claude-code',
    processId: 1003,
  };

  beforeEach(() => {
    manager = new SessionManager();
  });

  describe('removeSession', () => {

    it('continues notifying later listeners when one removal listener throws', () => {
      manager.addSession(mockSession1);
      const laterListener = vi.fn();
      const failingListener = vi.fn(() => { throw new Error('observer failure'); });
      manager.once('session:removed', failingListener);
      manager.on('session:removed', laterListener);

      expect(() => manager.removeSession(mockSession1.id)).not.toThrow();
      expect(manager.getSession(mockSession1.id)).toBeNull();
      expect(laterListener).toHaveBeenCalledOnce();
      expect(manager.listenerCount('session:removed')).toBe(1);
    });

    it('sets next session as active when removing active session', () => {
      manager.addSession(mockSession1);
      manager.addSession(mockSession2);
      manager.addSession(mockSession3);

      manager.removeSession(mockSession1.id);

      expect(manager.getActiveSession()?.id).toBe(mockSession2.id);
    });

    it('rejects ordinary removal of a locked session but permits forced cleanup', () => {
      manager.addSession({ ...mockSession1, locked: true });

      expect(() => manager.removeSession(mockSession1.id)).toThrow('is locked and cannot be closed');
      expect(manager.getSession(mockSession1.id)).not.toBeNull();

      manager.removeSession(mockSession1.id, { force: true });
      expect(manager.getSession(mockSession1.id)).toBeNull();
    });
  });

  describe('nextSession', () => {

    it('wraps around to first session when at end', () => {
      manager.addSession(mockSession1);
      manager.addSession(mockSession2);
      manager.setActiveSession(mockSession2.id);

      manager.nextSession();

      expect(manager.getActiveSession()?.id).toBe(mockSession1.id);
    });
  });

  describe('previousSession', () => {

    it('wraps around to last session when at start', () => {
      manager.addSession(mockSession1);
      manager.addSession(mockSession2);
      manager.addSession(mockSession3);

      manager.previousSession();

      expect(manager.getActiveSession()?.id).toBe(mockSession3.id);
    });
  });

  describe('renameSession', () => {
    beforeEach(() => {
      manager.addSession(mockSession1);
    });

    it('persists sessions after rename', () => {
      const persistSpy = vi.spyOn(manager as any, 'persistSessions');

      manager.renameSession(mockSession1.id, 'Persisted Name');

      expect(persistSpy).toHaveBeenCalled();
    });
  });
});
