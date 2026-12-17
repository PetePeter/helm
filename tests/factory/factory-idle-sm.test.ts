/** A sequence manager with no team for an hour is asked to close itself, never killed (the user's call). */
import { describe, expect, it, vi } from 'vitest';
import { askIdleSequenceManagers, IDLE_SM_ASK_AFTER_MS, IDLE_SM_ASK_TEXT } from '../../src/session/factory-idle-sm.js';
import type { SessionInfo } from '../../src/types/session.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const T0 = 10_000_000_000;
const s = (id: string, extra: Partial<SessionInfo> = {}): SessionInfo => ({ id, name: id, cliType: 'codex', processId: 1, factoryId: 'f1', ...extra } as SessionInfo);

function checker(sessions: SessionInfo[]) {
  let now = T0;
  const notify = vi.fn(async () => {});
  const seen = new Map<string, number>();
  const pass = () => askIdleSequenceManagers({ sessions: () => sessions, notify, now: () => now }, seen);
  return { pass, notify, advance: (ms: number) => { now += ms; } };
}

describe('askIdleSequenceManagers', () => {
  it('asks an SM an hour after it last had a team, whatever pings moved its clocks, then again an hour later', async () => {
    const sessions = [s('fm', { factoryRoleId: 'factory-manager' }), s('sm', { factoryRoleId: 'sequence-manager' })];
    const r = checker(sessions);
    expect(await r.pass()).toEqual([]);
    r.advance(IDLE_SM_ASK_AFTER_MS - 1);
    sessions[1].lastPromptAt = T0 + IDLE_SM_ASK_AFTER_MS - 2; // Helm's worker check and keep-warm move these
    expect(await r.pass()).toEqual([]);
    r.advance(1);
    expect(await r.pass()).toEqual(['sm']);
    expect(r.notify).toHaveBeenCalledWith('sm', IDLE_SM_ASK_TEXT);
    r.advance(IDLE_SM_ASK_AFTER_MS - 1);
    expect(await r.pass()).toEqual([]);
    r.advance(1);
    expect(await r.pass()).toEqual(['sm']);
    expect(r.notify).toHaveBeenCalledTimes(2);
  });

  it('restarts the hour when the SM has a team again, and never asks a busy one', async () => {
    const sessions = [s('sm', { factoryRoleId: 'sequence-manager' }), s('busy', { factoryRoleId: 'sequence-manager', activityLevel: 'active' })];
    const r = checker(sessions);
    await r.pass();
    r.advance(IDLE_SM_ASK_AFTER_MS / 2);
    sessions.push(s('w', { factoryRoleId: 'worker', createdBySessionId: 'sm' }));
    await r.pass();
    sessions.pop();
    r.advance(IDLE_SM_ASK_AFTER_MS / 2);
    expect(await r.pass()).toEqual([]);
    r.advance(IDLE_SM_ASK_AFTER_MS);
    expect(await r.pass()).toEqual(['sm']);
  });

  it('leaves other roles alone', async () => {
    const r = checker([s('fm', { factoryRoleId: 'factory-manager' }), s('w', { factoryRoleId: 'worker' })]);
    await r.pass();
    r.advance(IDLE_SM_ASK_AFTER_MS);
    expect(await r.pass()).toEqual([]);
    expect(r.notify).not.toHaveBeenCalled();
  });
});
