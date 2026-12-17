/** A sequence manager with no team for an hour is closed and its factory manager told (the user's call). */
import { describe, expect, it, vi } from 'vitest';
import { closeIdleSequenceManagers, IDLE_SM_CLOSE_AFTER_MS } from '../../src/session/factory-idle-sm.js';
import type { SessionInfo } from '../../src/types/session.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const T0 = 10_000_000_000;
const s = (id: string, extra: Partial<SessionInfo> = {}): SessionInfo => ({ id, name: id, cliType: 'codex', processId: 1, factoryId: 'f1', ...extra } as SessionInfo);

function reaper(sessions: SessionInfo[], close = vi.fn(async () => {})) {
  let now = T0;
  const notify = vi.fn(async () => {});
  const seen = new Map<string, number>();
  const pass = () => closeIdleSequenceManagers({ sessions: () => sessions, close, notify, now: () => now }, seen);
  return { pass, close, notify, advance: (ms: number) => { now += ms; } };
}

describe('closeIdleSequenceManagers', () => {
  it('closes an SM an hour after it last had a team, whatever pings moved its clocks, and tells its FM once', async () => {
    const sessions = [s('fm', { factoryRoleId: 'factory-manager' }), s('sm', { factoryRoleId: 'sequence-manager' })];
    const r = reaper(sessions);
    expect(await r.pass()).toEqual([]);
    r.advance(IDLE_SM_CLOSE_AFTER_MS - 1);
    sessions[1].lastPromptAt = T0 + IDLE_SM_CLOSE_AFTER_MS - 2; // Helm's worker check and keep-warm move these
    expect(await r.pass()).toEqual([]);
    r.advance(1);
    expect(await r.pass()).toEqual(['sm']);
    expect(r.close).toHaveBeenCalledWith('sm');
    expect(r.notify).toHaveBeenCalledTimes(1);
    expect(r.notify).toHaveBeenCalledWith('fm', expect.stringMatching(/idle.*factory_spawn/s));
  });

  it('restarts the hour when the SM has a team again, and never closes a busy one', async () => {
    const sessions = [s('sm', { factoryRoleId: 'sequence-manager' }), s('busy', { factoryRoleId: 'sequence-manager', activityLevel: 'active' })];
    const r = reaper(sessions);
    await r.pass();
    r.advance(IDLE_SM_CLOSE_AFTER_MS / 2);
    sessions.push(s('w', { factoryRoleId: 'worker', createdBySessionId: 'sm' }));
    await r.pass();
    sessions.pop();
    r.advance(IDLE_SM_CLOSE_AFTER_MS / 2);
    expect(await r.pass()).toEqual([]);
    r.advance(IDLE_SM_CLOSE_AFTER_MS);
    expect(await r.pass()).toEqual(['sm']);
  });

  it('leaves other roles alone, and tells nobody when the close is refused', async () => {
    const refused = vi.fn(async () => { throw new Error('worktree still there'); });
    const r = reaper([s('fm', { factoryRoleId: 'factory-manager' }), s('w', { factoryRoleId: 'worker' }), s('sm', { factoryRoleId: 'sequence-manager' })], refused);
    await r.pass();
    r.advance(IDLE_SM_CLOSE_AFTER_MS);
    expect(await r.pass()).toEqual([]);
    expect(r.notify).not.toHaveBeenCalled();
  });
});
