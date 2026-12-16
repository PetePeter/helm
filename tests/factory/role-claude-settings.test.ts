/** A claude worker is confined by a settings file Helm writes at spawn, over real git worktrees. */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { claudeAbsolutePattern } from '../../src/session/role-spawn-args.js';
import { makeFactoryHarness } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 });

describe('claude role settings', () => {
  it('confines a worker: file tools in its worktree only, no .git, not the main checkout', async () => {
    const h = makeFactoryHarness({ git: true });
    const factory = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main', pushToRemote: false });
    const fm = h.service.spawnCli('claude-code', h.workDir, 'FM', { roleId: 'factory-manager', factoryId: factory.id });
    const sm = await h.service.factorySpawn(fm.id, { roleId: 'sequence-manager', sequence: 'S', cliTypeId: 'claude-code' });
    const plan = h.planManager.create(h.workDir, 'Thing', 'do it');
    const worker = await h.service.factorySpawn(sm.sessionId, { roleId: 'worker', planId: plan.humanId!, cliTypeId: 'claude-code' });
    const settings = JSON.parse(readFileSync(join(h.paths.roleSettingsDir, `${worker.sessionId}.json`), 'utf8'));
    expect(settings.permissions.blockWritesOutsideWorkingDirectories).toBe(true);
    expect(settings.permissions.deny).toContain('Edit(**/.git/**)');
    expect(settings.permissions.deny).toContain(`Edit(${claudeAbsolutePattern(h.workDir)}/**)`);
    // Helm's own configuration (settings, the MCP token, role files) is unreadable to a confined role.
    expect(settings.permissions.deny).toContain(`Read(${claudeAbsolutePattern(dirname(h.paths.roleSettingsDir))}/**)`);
  });

  it('keeps Helm\'s config out of a codex worker\'s writable set: only the worktree\'s own git dirs are added', async () => {
    const h = makeFactoryHarness({ git: true });
    const factory = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main', pushToRemote: false });
    const fm = h.service.spawnCli('claude-code', h.workDir, 'FM', { roleId: 'factory-manager', factoryId: factory.id });
    const sm = await h.service.factorySpawn(fm.id, { roleId: 'sequence-manager', sequence: 'S', cliTypeId: 'claude-code' });
    const plan = h.planManager.create(h.workDir, 'Thing', 'do it');
    await h.service.factorySpawn(sm.sessionId, { roleId: 'worker', planId: plan.humanId!, cliTypeId: 'codex' });
    const command = (h.ptyManager.spawn.mock.calls.at(-1) as unknown as [{ rawCommand: string }])[0].rawCommand;
    const addedDirs = [...command.matchAll(/--add-dir "([^"]+)"/g)].map(match => match[1].replace(/\\/g, '/').toLowerCase());
    expect(addedDirs.length).toBeGreaterThan(0);
    const configDir = dirname(h.paths.roleSettingsDir).replace(/\\/g, '/').toLowerCase();
    for (const dir of addedDirs) expect(dir.startsWith(configDir), dir).toBe(false);
    expect(command.toLowerCase().replace(/\\/g, '/')).not.toContain(configDir);
  });
});
