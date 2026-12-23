import { describe, it, expect } from 'vitest';
import { getSessionInfo } from '../src/mcp/guides/session-info-guide';

class FakeSessionManager {
  getSession(_id: string) {
    return { workingDir: '/home/user/project' };
  }
}

describe('getSessionInfo', () => {
  const authContext = { sessionId: 'test-session-123' };
  const mgr = new FakeSessionManager() as any;

  describe('response shape', () => {

    it('does not include mcp_url or mcp_token', () => {
      const info = getSessionInfo(mgr, authContext);
      expect(info).not.toHaveProperty('mcp_url');
      expect(info).not.toHaveProperty('mcp_token');
    });
  });
});
