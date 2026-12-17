/** A sequence manager with no team, idle an hour, is closed and its factory manager told (the user's call). */
import { describe, expect, it, vi } from 'vitest';
import { closeIdleSequenceManagers, IDLE_SM_CLOSE_AFTER_MS } from '../../src/session/factory-idle-sm.js';
import type { SessionInfo } from '../../src/types/session.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const NOW = 10_000_000_000;
const s = (id: string, extra: Partial<SessionInfo> = {}): SessionInfo => ({ id, name: id, cliType: 'codex', processId: 1, factoryId: 'f1', ...extra } as SessionInfo);
const old = NOW - IDLE_SM_CLOSE_AFTER_MS - 1;

function run(sessions: SessionInfo[], close = vi.fn(async () => {})) {
  const notify = vi.fn(async () => {});
  return closeIdleSequenceManagers({ sessions: () => sessions, close, notify, now: () => NOW }).then(closed => ({ closed, close, notify }));
}

describe('closeIdleSequenceManagers', () => {
  it('closes an SM with no live members that has been idle an hour, and tells its factory manager once', async () => {
    const { closed, close, notify } = await run([
      s('fm', { factoryRoleId: 'factory-manager' }),
      s('sm', { factoryRoleId: 'sequence-manager', lastPromptAt: old, lastOutputAt: old }),
    ]);
    expect(closed).toEqual(['sm']);
    expect(close).toHaveBeenCalledWith('sm');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('fm', expect.stringMatching(/idle.*factory_spawn/s));
  });

  it('keeps an SM that still has a worker or reviewer, is busy, or was active within the hour', async () => {
    const { closed } = await run([
      s('fm', { factoryRoleId: 'factory-manager' }),
      s('sm1', { factoryRoleId: 'sequence-manager', lastPromptAt: old }),
      s('w', { factoryRoleId: 'worker', createdBySessionId: 'sm1' }),
      s('sm2', { factoryRoleId: 'sequence-manager', lastPromptAt: old, activityLevel: 'active' }),
      s('sm3', { factoryRoleId: 'sequence-manager', lastPromptAt: old, lastOutputAt: NOW - 60_000 }),
      s('sm4', { factoryRoleId: 'sequence-manager', createdAt: NOW - 60_000 }),
    ]);
    expect(closed).toEqual([]);
  });

  it('leaves other roles alone, and tells nobody when the close is refused', async () => {
    const refused = vi.fn(async () => { throw new Error('worktree still there'); });
    const { closed, notify } = await run([
      s('fm', { factoryRoleId: 'factory-manager', lastPromptAt: old }),
      s('w', { factoryRoleId: 'worker', lastPromptAt: old }),
      s('sm', { factoryRoleId: 'sequence-manager', lastPromptAt: old }),
    ], refused);
    expect(closed).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });
});
