/** The enforcement level: derived from what a CLI offers, reported to the UI, recorded on the session, never a gate. */
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveRoleEnforcement } from '../../src/session/role-enforcement.js';
import { BUILTIN_ROLES } from '../../src/session/role-manager.js';
import { loadSessions, saveSessions, serializeSession } from '../../src/session/session-persistence.js';
import { buildFactoryStatus } from '../../src/session/factory-status.js';
import { makeFactoryHarness } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const role = (id: string) => BUILTIN_ROLES.find(r => r.id === id)!;

describe('deriveRoleEnforcement', () => {
  // Hooks are a role's only limit: Helm passes no sandbox or permissions file.
  const table: Array<[string, { hooksSupported: boolean; hooksInstalled: boolean }, string]> = [
    ['hooks installed: full', { hooksSupported: true, hooksInstalled: true }, 'full'],
    ['hooks supported but not installed: none', { hooksSupported: true, hooksInstalled: false }, 'none'],
    ['no hooks at all (a plain shell): none', { hooksSupported: false, hooksInstalled: false }, 'none'],
  ];
  it.each(table)('%s', (_label, caps, level) => {
    for (const roleId of ['worker', 'reviewer', 'sequence-manager']) {
      expect(deriveRoleEnforcement(role(roleId), caps).level, roleId).toBe(level);
    }
    // The factory manager writes anywhere: nothing to enforce.
    expect(deriveRoleEnforcement(role('factory-manager'), caps).level).toBe('full');
  });

  it('has nothing to enforce for a role that may write anywhere', () => {
    expect(deriveRoleEnforcement(role('adhoc'), { hooksSupported: false, hooksInstalled: false }).level).toBe('full');
  });

  it('gives a one-line reason that tells the user what to do', () => {
    const none = deriveRoleEnforcement(role('worker'), { hooksSupported: true, hooksInstalled: false });
    expect(none.reason).toContain('Settings > Hooks');
    expect(none.reason).not.toContain('\n');
  });
});

describe('the level per CLI type, from the real service', () => {
  it('derives it from the CLI\'s hooks and spawn confinement, not its name', async () => {
    const h = makeFactoryHarness();
    const service = (h.service as any).factoryService;
    const level = async (cliTypeId: string, roleId = 'worker') => (await service.enforcementFor(cliTypeId, role(roleId))).level;

    expect(await level('claude-code')).toBe('full');
    expect(await level('codex', 'reviewer')).toBe('full');
    h.hooksInstalled.delete('codex');
    expect(await level('codex')).toBe('none'); // no hooks: nothing confines it
    h.hooksInstalled.delete('claude-code');
    expect(await level('claude-code', 'reviewer')).toBe('none');
    expect(await level('claude-code', 'factory-manager')).toBe('full'); // writes anywhere: nothing to enforce
    expect(await level('copilot')).toBe('none'); // hooks supported but not installed, nothing to pass at spawn
    h.hooksInstalled.add('copilot');
    expect(await level('copilot')).toBe('full');
    h.hooksInstalled.add('plain');
    expect(await level('plain')).toBe('none'); // no hooks Helm drives: "installed" cannot count
  });

  it('is the table the UI reads: every CLI type by every restricted role, with a reason', async () => {
    const h = makeFactoryHarness();
    h.hooksInstalled.delete('codex');
    const table = await h.service.roleEnforcementTable();

    expect(Object.keys(table).sort()).toEqual(['claude-code', 'codex', 'copilot', 'plain']);
    expect(Object.keys(table.codex.roles).sort()).toEqual(['reviewer', 'sequence-manager', 'worker']); // the factory manager writes anywhere: not restricted
    expect(table['claude-code'].roles.worker.level).toBe('full');
    expect(table.codex.roles.worker.level).toBe('none');
    expect(table.copilot.roles.reviewer.level).toBe('none');
    expect(table.plain.name).toBe('Plain tool');
    expect(table.codex.roles.worker.reason.length).toBeGreaterThan(10);
  });
});

describe('the flag on the session', () => {
  it('survives persistence, and an invalid value is dropped on load', () => {
    const base = { id: 's', name: 'S', cliType: 'c', processId: 1, factoryRoleId: 'worker' };
    expect(serializeSession({ ...base, roleEnforcement: 'partial' })).toMatchObject({ roleEnforcement: 'partial' });
    expect(serializeSession({ ...base, roleEnforcement: 'none' })).toMatchObject({ roleEnforcement: 'none' });
    expect(serializeSession(base)).not.toHaveProperty('roleEnforcement');

    const dir = mkdtempSync(join(tmpdir(), 'helm-enforcement-'));
    try {
      const file = join(dir, 'sessions.yaml');
      saveSessions([{ ...base, roleEnforcement: 'none' } as never, { ...base, id: 't', roleEnforcement: 'bogus' } as never], file);
      const loaded = loadSessions(file);
      expect(loaded.find(s => s.id === 's')?.roleEnforcement).toBe('none');
      expect(loaded.find(s => s.id === 't')?.roleEnforcement).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shows on the member of the factory tree, for the row and the pane', () => {
    const status = buildFactoryStatus({
      factories: [{ id: 'f1', projectId: 'p', name: 'A', targetBranch: 'main', maxWorkers: 3, pushToRemote: false }],
      sessions: [
        { id: 'm', name: 'M', cliType: 'c', processId: 1, factoryId: 'f1', factoryRoleId: 'factory-manager' },
        { id: 'w', name: 'W', cliType: 'c', processId: 1, factoryId: 'f1', factoryRoleId: 'worker', createdBySessionId: 'm', roleEnforcement: 'none' },
      ] as never,
      roleWrite: () => 'worktree',
      repoDir: () => undefined,
      startablePlans: () => [], planOf: () => null,
    }, {});
    const manager = status.factories[0].members[0];
    expect(manager).not.toHaveProperty('roleEnforcement');
    expect(manager.children[0]).toMatchObject({ sessionId: 'w', roleEnforcement: 'none' });
  });

  it('is re-derived when a CLI switch or clone moves the session to another CLI', async () => {
    const h = makeFactoryHarness();
    h.sessions.set('w', { id: 'w', name: 'W', cliType: 'copilot', factoryRoleId: 'worker', factoryId: 'f', roleEnforcement: 'none' });
    await h.service.refreshRoleEnforcement('w');
    expect(h.sessions.get('w')?.roleEnforcement).toBe('none');

    h.hooksInstalled.add('copilot'); // the user installs its hooks
    await h.service.refreshRoleEnforcement('w');
    expect(h.sessions.get('w')?.roleEnforcement).toBeUndefined();

    h.sessions.set('w', { ...h.sessions.get('w')!, cliType: 'codex' });
    h.hooksInstalled.delete('codex'); // and it moves to a CLI that cannot enforce
    await h.service.refreshRoleEnforcement('w');
    expect(h.sessions.get('w')?.roleEnforcement).toBe('none');
  });
});
