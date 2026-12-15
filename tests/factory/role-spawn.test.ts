import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serializeSession } from '../../src/session/session-persistence.js';
import { makeFactoryHarness } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('spawning a session with a role', () => {
  it('records the role on the session and delivers its brief before the task', async () => {
    const h = makeFactoryHarness();
    const created = h.service.spawnCli('claude-code', process.cwd(), 'Rev', { roleId: 'reviewer', initialPrompt: 'Review P-1.' });
    await vi.advanceTimersByTimeAsync(1000);

    expect(h.sessions.get(created.id)?.factoryRoleId).toBe('reviewer');
    const text = h.delivered.find(d => d.sessionId === created.id)!.text;
    expect(text.indexOf('[HELM_ROLE reviewer]')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('[HELM_ROLE reviewer]')).toBeLessThan(text.indexOf('Review P-1.'));
  });

  it('leaves an ad hoc spawn exactly as it was: no role, no brief', async () => {
    const h = makeFactoryHarness();
    const created = h.service.spawnCli('claude-code', process.cwd(), 'Plain', { roleId: 'adhoc', initialPrompt: 'Do it.' });
    await vi.advanceTimersByTimeAsync(1000);

    expect(h.sessions.get(created.id)).not.toHaveProperty('factoryRoleId');
    expect(h.delivered.find(d => d.sessionId === created.id)!.text).toBe('Do it.');
  });

  it('refuses an unknown role before anything spawns', () => {
    const h = makeFactoryHarness();
    expect(() => h.service.spawnCli('claude-code', process.cwd(), 'X', { roleId: 'janitor' })).toThrow(/Unknown role/);
    expect(h.ptyManager.spawn).not.toHaveBeenCalled();
  });

  it('points a worktree role at factory_spawn instead of spawning it in the shared checkout', () => {
    const h = makeFactoryHarness();
    expect(() => h.service.spawnCli('claude-code', process.cwd(), 'W', { roleId: 'worker' })).toThrow(/factory_spawn/);
    expect(h.ptyManager.spawn).not.toHaveBeenCalled();
  });

  it('stops a role without canSpawn from creating sessions, but not adhoc or boss callers', () => {
    const h = makeFactoryHarness();
    h.sessions.set('reviewer-1', { id: 'reviewer-1', name: 'R', cliType: 'claude-code', factoryRoleId: 'reviewer' });
    h.sessions.set('boss-1', { id: 'boss-1', name: 'B', cliType: 'claude-code', factoryRoleId: 'boss' });
    h.sessions.set('plain-1', { id: 'plain-1', name: 'P', cliType: 'claude-code' });

    expect(() => h.service.spawnCli('claude-code', process.cwd(), 'x', { creatorSessionId: 'reviewer-1' })).toThrow(/may not create sessions/);
    expect(() => h.service.spawnCli('claude-code', process.cwd(), 'x', { creatorSessionId: 'boss-1' })).not.toThrow();
    expect(() => h.service.spawnCli('claude-code', process.cwd(), 'x', { creatorSessionId: 'plain-1' })).not.toThrow();
  });

  it('keeps the role when a session switches CLI', async () => {
    const h = makeFactoryHarness();
    const created = h.service.spawnCli('claude-code', process.cwd(), 'Rev', { roleId: 'reviewer' });
    h.sessions.set(created.id, { ...h.sessions.get(created.id), workingDir: process.cwd() });
    vi.spyOn(await import('../../src/session/transcript-strip.js'), 'writeStrippedTranscript').mockReturnValue('x.md');

    const switched = (h.service as any).sessionService.switchCli(created.id, 'claude-code', {});
    expect(h.sessions.get(switched.newSessionId)?.factoryRoleId).toBe('reviewer');
  });
});

describe('factoryRoleId persistence', () => {
  it('is written to disk for a role session and omitted for adhoc (invariant 6 allow-list)', () => {
    const base = { id: 's', name: 'S', cliType: 'c', processId: 1 };
    expect(serializeSession({ ...base, factoryRoleId: 'worker' })).toMatchObject({ factoryRoleId: 'worker' });
    expect(serializeSession(base)).not.toHaveProperty('factoryRoleId');
  });
});
