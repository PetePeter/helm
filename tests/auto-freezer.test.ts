/** AutoFreezer: a session past its CLI's long cache freezes itself. */

import { describe, expect, it, vi } from 'vitest';
import { AutoFreezer } from '../src/session/auto-freezer.js';
import { SessionManager } from '../src/session/manager.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const MIN = 60_000;
const NOW = 10_000 * MIN;

function setup(patch: Record<string, unknown> = {}, cacheExpireMinutes = 60) {
  const sessions = new SessionManager();
  sessions.addSession({ id: 's1', name: 'worker', cliType: 'test', processId: 1, workingDir: 'C:/w', ...patch });
  const freezer = new AutoFreezer(sessions, () => ({ cacheExpireMinutes }), { now: () => NOW });
  return { sessions, freezer };
}

describe('AutoFreezer', () => {
  it('freezes a session whose last prompt is past the long cache', () => {
    const { sessions, freezer } = setup({ lastPromptAt: NOW - 61 * MIN });
    freezer.tick();
    expect(sessions.getSession('s1')?.frozen).toBe(true);
  });

  it('leaves a session inside the window, a never-prompted one, and the operator alone', () => {
    for (const patch of [{ lastPromptAt: NOW - 59 * MIN }, {}, { lastPromptAt: NOW - 61 * MIN, role: 'operator' }]) {
      const { sessions, freezer } = setup(patch);
      freezer.tick();
      expect(sessions.getSession('s1')?.frozen).toBeFalsy();
    }
  });

  it('never freezes while keep-warm is on, and freezes once it is off', () => {
    const on = setup({ lastPromptAt: NOW - 61 * MIN, keepWarm: true });
    on.freezer.tick();
    expect(on.sessions.getSession('s1')?.frozen).toBeFalsy();

    const off = setup({ lastPromptAt: NOW - 61 * MIN });
    off.freezer.tick();
    expect(off.sessions.getSession('s1')?.frozen).toBe(true);
  });

  it('never freezes a factory member, and logs the exemption once', async () => {
    const { logger } = await import('../src/utils/logger.js');
    vi.mocked(logger.debug).mockClear();
    const { sessions, freezer } = setup({ lastPromptAt: NOW - 61 * MIN, factoryId: 'f1' });
    freezer.tick();
    freezer.tick();
    expect(sessions.getSession('s1')?.frozen).toBeFalsy();
    expect(vi.mocked(logger.debug)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.debug).mock.calls[0][0]).toContain('factory member');
  });

  it('thawing restarts the clock so the session does not refreeze on the next tick', () => {
    const { sessions, freezer } = setup({ lastPromptAt: NOW - 61 * MIN });
    freezer.tick();
    sessions.setSessionFrozen('s1', false, NOW);
    freezer.tick();
    expect(sessions.getSession('s1')?.frozen).toBe(false);
  });

  it('never freezes a tool whose cache timer is Off (0)', () => {
    const { sessions, freezer } = setup({ lastPromptAt: 0 }, 0);
    freezer.tick();
    expect(sessions.getSession('s1')?.frozen).toBeFalsy();
  });
});
