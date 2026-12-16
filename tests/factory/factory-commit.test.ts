/** factory_commit against a real temp git repository: Helm commits for a sandboxed worker. */
import { describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { makeFactoryHarness, sh } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 });

async function setup() {
  const h = makeFactoryHarness({ git: true });
  const factory = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main', pushToRemote: false });
  const fm = h.service.spawnCli('claude-code', h.workDir, 'FM', { roleId: 'factory-manager', factoryId: factory.id });
  const plan = h.planManager.create(h.workDir, 'Add the Feature!', 'do it');
  const worker = await h.service.factorySpawn(fm.id, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' });
  const deps: McpToolDispatcherDeps = { service: h.service, setPlanStateWithValidation: () => ({}), completePlanWithValidation: () => ({}) };
  const commit = (sessionId: string, message: string) => callMcpTool(deps, 'factory_commit', { message }, { sessionId });
  return { h, fm, worker, commit };
}

describe('factory_commit', () => {
  it('commits every change in the worker\'s own worktree onto its branch', async () => {
    const { worker, commit } = await setup();
    const dir = worker.worktree!.path;
    writeFileSync(join(dir, 'new.txt'), 'hi');
    const result = await commit(worker.sessionId, 'Add new.txt') as { sha: string; branch: string };
    expect(result.branch).toBe(worker.worktree!.branch);
    expect(sh(dir, 'rev-parse', 'HEAD')).toBe(result.sha);
    expect(sh(dir, 'log', '-1', '--format=%s')).toBe('Add new.txt');
    expect(sh(dir, 'status', '--porcelain')).toBe('');
  });

  it('refuses when nothing changed', async () => {
    const { worker, commit } = await setup();
    await expect(commit(worker.sessionId, 'empty')).rejects.toThrow(/Nothing to commit/);
  });

  it('refuses a member with no worktree of its own, and a session outside any factory', async () => {
    const { h, fm, commit } = await setup();
    await expect(commit(fm.id, 'x')).rejects.toThrow(/no worktree of its own/);
    const plain = h.service.spawnCli('claude-code', h.workDir, 'plain', {});
    await expect(commit(plain.id, 'x')).rejects.toThrow(/factory member/);
  });

  it('refuses a worktree switched off its branch', async () => {
    const { worker, commit } = await setup();
    const dir = worker.worktree!.path;
    sh(dir, 'checkout', '-q', '-b', 'elsewhere');
    writeFileSync(join(dir, 'new.txt'), 'hi');
    await expect(commit(worker.sessionId, 'x')).rejects.toThrow(/not your branch/);
  });
});
