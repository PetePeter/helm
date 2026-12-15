/** The enforcement level: derived from what a CLI offers, reported to the UI, recorded on the session, never a gate. */
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveRoleEnforcement, recordedEnforcement } from '../../src/session/role-enforcement.js';
import { BUILTIN_ROLES } from '../../src/session/role-manager.js';
import { loadSessions, saveSessions, serializeSession } from '../../src/session/session-persistence.js';
import { buildFactoryStatus } from '../../src/session/factory-status.js';
import { makeFactoryHarness } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const role = (id: string) => BUILTIN_ROLES.find(r => r.id === id)!;

describe('deriveRoleEnforcement', () => {
  const table: Array<[string, { hooksSupported: boolean; hooksInstalled: boolean; spawnConfinement: boolean }, string]> = [
    ['hooks installed and spawn arguments: full', { hooksSupported: true, hooksInstalled: true, spawnConfinement: true }, 'full'],
    ['hooks installed, no spawn arguments (a hooked copilot): full, the gate runs as hooks', { hooksSupported: true, hooksInstalled: true, spawnConfinement: false }, 'full'],
    ['hooks supported but not installed, spawn arguments (codex without hooks): partial', { hooksSupported: true, hooksInstalled: false, spawnConfinement: true }, 'partial'],
    ['no hooks at all but spawn arguments: partial', { hooksSupported: false, hooksInstalled: false, spawnConfinement: true }, 'partial'],
    ['hooks supported but not installed, no spawn arguments (copilot): none', { hooksSupported: true, hooksInstalled: false, spawnConfinement: false }, 'none'],
    ['no hooks and no spawn arguments (a plain shell): none', { hooksSupported: false, hooksInstalled: false, spawnConfinement: false }, 'none'],
  ];
  it.each(table)('%s', (_label, caps, level) => {
    for (const roleId of ['worker', 'reviewer', 'factory-manager', 'sequence-manager']) {
      expect(deriveRoleEnforcement(role(roleId), caps).level, roleId).toBe(level);
    }
  });

  it('is none, naming the flag, when the CLI type runs with a sandbox-bypass flag, whatever its hooks', () => {
    const caps = { hooksSupported: true, hooksInstalled: true, spawnConfinement: true, bypassFlag: '--yolo' };
    expect(deriveRoleEnforcement(role('worker'), caps)).toEqual({ level: 'none', reason: 'CLI type runs with --yolo' });
    expect(deriveRoleEnforcement(role('adhoc'), caps).level).toBe('full');
  });

  it('has nothing to enforce for a role that may write anywhere', () => {
    expect(deriveRoleEnforcement(role('adhoc'), { hooksSupported: false, hooksInstalled: false, spawnConfinement: false }).level).toBe('full');
  });

  it('gives a one-line reason that tells the user what to do', () => {
    const none = deriveRoleEnforcement(role('worker'), { hooksSupported: true, hooksInstalled: false, spawnConfinement: false });
    expect(none.reason).toContain('Settings > Hooks');
    expect(none.reason).not.toContain('\n');
  });

  it('records only a limited level', () => {
    expect(recordedEnforcement({ level: 'full', reason: '' })).toBeUndefined();
    expect(recordedEnforcement({ level: 'partial', reason: '' })).toBe('partial');
    expect(recordedEnforcement({ level: 'none', reason: '' })).toBe('none');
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
    expect(await level('codex')).toBe('partial'); // sandbox args, no hooks: the git and path rules do not run
    h.hooksInstalled.delete('claude-code');
    expect(await level('claude-code', 'factory-manager')).toBe('partial');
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
    expect(Object.keys(table.codex.roles).sort()).toEqual(['factory-manager', 'reviewer', 'sequence-manager', 'worker']);
    expect(table['claude-code'].roles.worker.level).toBe('full');
    expect(table.codex.roles.worker.level).toBe('partial');
    expect(table.copilot.roles.reviewer.level).toBe('none');
    expect(table.plain.name).toBe('plain');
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
      projectDir: () => undefined,
      readyPlans: () => 0,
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
    expect(h.sessions.get('w')?.roleEnforcement).toBe('partial');
  });
});
