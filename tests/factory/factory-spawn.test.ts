/** factory_spawn against a real temp git repository and a real PlanManager. */
import { describe, expect, it, vi } from 'vitest';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { HARD_DENY_TOOLS } from '../../src/mcp/peer/inbound-call-gate.js';
import { slugify } from '../../src/mcp/services/helm-factory-service.js';
import { branchExists, worktreePathFor } from '../../src/session/factory-git.js';
import { normalizeProjectPath as norm } from '../../src/session/project-identity.js';
import { makeFactoryHarness, sh } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/** A factory with a factory-manager session and one ready plan, in a real repo. */
function setup(factoryOptions: { maxWorkers?: number } = {}) {
  const h = makeFactoryHarness({ git: true });
  const factory = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main', pushToRemote: false, ...factoryOptions });
  const manager = h.service.spawnCli('claude-code', h.workDir, 'Manager', { roleId: 'factory-manager', factoryId: factory.id });
  const plan = h.planManager.create(h.workDir, 'Add the Feature!', 'do it');
  const deps: McpToolDispatcherDeps = { service: h.service, setPlanStateWithValidation: () => ({}), completePlanWithValidation: () => ({}) };
  const call = (sessionId: string, args: Record<string, unknown>) => callMcpTool(deps, 'factory_spawn', args, { sessionId });
  const spawnWorker = (planId = plan.humanId!, extra: Record<string, unknown> = {}) =>
    h.service.factorySpawn(manager.id, { planId, roleId: 'worker', cliTypeId: 'claude-code', ...extra });
  return { h, factory, manager, plan, call, spawnWorker };
}

describe('factory_spawn: a worker', () => {
  it('gets a worktree P-<plan>-<slug> cut from the target branch, and works in it', async () => {
    const { h, factory, manager, plan, spawnWorker } = setup();
    const result = await spawnWorker();

    const branch = `${plan.humanId}-add-the-feature`;
    const path = worktreePathFor(h.workDir, branch);
    // The project path is stored normalised (lower-cased on Windows), so compare paths the way Helm does.
    expect(result.worktree).toMatchObject({ branch, baseBranch: 'main' });
    expect(norm(result.worktree!.path)).toBe(norm(path));
    expect(existsSync(path)).toBe(true);
    expect(sh(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(branch);
    expect(norm((h.ptyManager.spawn.mock.calls.at(-1) as unknown as [{ cwd: string }])[0].cwd)).toBe(norm(path));

    expect(h.sessions.get(result.sessionId)).toMatchObject({
      factoryRoleId: 'worker', factoryId: factory.id, createdBySessionId: manager.id, reportsTo: manager.id, currentPlanId: plan.id,
    });
    expect(h.projectStore.getById(h.project.id)?.alternatePaths?.map(norm)).toContain(norm(path));
  });

  it('joins the factory of the manager that calls it, with no factoryId argument', async () => {
    const { h, factory, spawnWorker } = setup();
    expect(h.sessions.get((await spawnWorker()).sessionId)?.factoryId).toBe(factory.id);
  });

  it('goes through the MCP dispatcher with the caller as superior', async () => {
    const { h, manager, plan, call } = setup();
    const result = await call(manager.id, { planId: plan.humanId, roleId: 'worker', cliTypeId: 'claude-code' }) as { sessionId: string };
    expect(h.sessions.get(result.sessionId)?.createdBySessionId).toBe(manager.id);
    expect(HARD_DENY_TOOLS.has('factory_spawn')).toBe(true);
  });
});

describe('factory_spawn: the branch model is the same at every level', () => {
  it('gives a sequence manager its own S-<slug> branch from the target, and cuts its worker from THAT branch', async () => {
    const { h, manager, plan } = setup();
    const seq = await h.service.factorySpawn(manager.id, { roleId: 'sequence-manager', sequence: 'Checkout flow', cliTypeId: 'claude-code' });
    expect(seq.worktree).toMatchObject({ branch: 'S-checkout-flow', baseBranch: 'main' });
    expect(h.sessions.get(seq.sessionId)).toMatchObject({ factoryRoleId: 'sequence-manager', createdBySessionId: manager.id });

    // The SM's branch moves on; its worker must start from there, not from main.
    writeFileSync(join(seq.worktree!.path, 'seq.txt'), 'seq work\n');
    sh(seq.worktree!.path, 'add', '-A'); sh(seq.worktree!.path, 'commit', '-q', '-m', 'seq');

    const worker = await h.service.factorySpawn(seq.sessionId, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' });
    expect(worker.worktree).toMatchObject({ branch: `${plan.humanId}-add-the-feature`, baseBranch: 'S-checkout-flow' });
    expect(existsSync(join(worker.worktree!.path, 'seq.txt'))).toBe(true);
    expect(h.sessions.get(worker.sessionId)).toMatchObject({ createdBySessionId: seq.sessionId, reportsTo: seq.sessionId, factoryId: h.sessions.get(seq.sessionId)!.factoryId });
  });

  it('needs a sequence name for a sequence manager and a plan for a worker', async () => {
    const { h, manager, plan } = setup();
    await expect(h.service.factorySpawn(manager.id, { roleId: 'sequence-manager', cliTypeId: 'claude-code' })).rejects.toThrow(/pass sequence/);
    await expect(h.service.factorySpawn(manager.id, { roleId: 'worker', cliTypeId: 'claude-code' })).rejects.toThrow(/pass planId/);
    expect(plan).toBeDefined();
  });

  it('keeps the factory manager the root: it is made with session_create, never factory_spawn', async () => {
    const { h, manager } = setup();
    await expect(h.service.factorySpawn(manager.id, { roleId: 'factory-manager', cliTypeId: 'claude-code' })).rejects.toThrow(/root of its factory/);
  });
});

describe('factory_spawn: other roles', () => {
  it('puts a reviewer in the project directory with no worktree and no plan claim', async () => {
    const { h, manager, plan } = setup();
    const result = await h.service.factorySpawn(manager.id, { planId: plan.humanId!, roleId: 'reviewer', cliTypeId: 'codex' });
    expect(result.worktree).toBeUndefined();
    expect(h.sessions.get(result.sessionId)).toMatchObject({ factoryRoleId: 'reviewer', reportsTo: manager.id, workingDir: expect.any(String) });
    expect(h.sessions.get(result.sessionId)?.currentPlanId).toBeUndefined();
  });

  it('will not spawn an adhoc session (that is session_create)', async () => {
    const { h, manager, plan } = setup();
    await expect(h.service.factorySpawn(manager.id, { planId: plan.humanId!, roleId: 'adhoc', cliTypeId: 'claude-code' })).rejects.toThrow(/session_create/);
  });
});

describe('factory_spawn: refusals leave nothing behind', () => {
  it('refuses a caller whose role cannot spawn', async () => {
    const { h, plan, spawnWorker } = setup();
    const worker = await spawnWorker();
    await expect(h.service.factorySpawn(worker.sessionId, { planId: plan.humanId!, roleId: 'reviewer', cliTypeId: 'claude-code' })).rejects.toThrow(/may not create sessions/);
  });

  it('refuses beyond maxWorkers, counting workers only', async () => {
    const { h, manager, plan, spawnWorker } = setup({ maxWorkers: 1 });
    await h.service.factorySpawn(manager.id, { planId: plan.humanId!, roleId: 'reviewer', cliTypeId: 'claude-code' });
    await spawnWorker();
    const second = h.planManager.create(h.workDir, 'Second', 'x');
    await expect(spawnWorker(second.humanId!)).rejects.toThrow(/1 of 1 workers/);
    expect(await branchExists(h.workDir, `${second.humanId}-second`)).toBe(false);
  });

  it('refuses when the weekly quota of that CLI type is 85% used, but not below it or for another type', async () => {
    const { h, manager, spawnWorker } = setup();
    const quota = (weekly: number) => ({
      fiveHour: { usedPercent: 10, resetsAtEpochMs: Date.now() + 3_600_000 },
      weekly: { usedPercent: weekly, resetsAtEpochMs: Date.now() + 86_400_000 },
      measuredAtEpochMs: Date.now(),
    });
    h.sessions.set(manager.id, { ...h.sessions.get(manager.id), quotaUsage: quota(84) });
    await spawnWorker();
    h.sessions.set(manager.id, { ...h.sessions.get(manager.id), quotaUsage: quota(85) });
    const next = h.planManager.create(h.workDir, 'Next', 'x');
    await expect(spawnWorker(next.humanId!)).rejects.toThrow(/85% used|quota/);
    await expect(h.service.factorySpawn(manager.id, { planId: next.humanId!, roleId: 'worker', cliTypeId: 'codex' })).resolves.toBeDefined();
  });

  it('refuses a name another factory already owns, without touching the existing worker', async () => {
    const { h, plan, spawnWorker } = setup();
    const first = await spawnWorker();
    const other = h.factories.create({ projectId: h.project.id, name: 'Beta', targetBranch: 'main' });
    const otherManager = h.service.spawnCli('claude-code', h.workDir, 'Manager 2', { roleId: 'factory-manager', factoryId: other.id });
    await expect(h.service.factorySpawn(otherManager.id, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' })).rejects.toThrow(/already exists/);
    expect(existsSync(first.worktree!.path)).toBe(true);
    expect([...h.sessions.values()].filter(s => s.factoryRoleId === 'worker')).toHaveLength(1);
  });

  it('refuses another factory, a plan of another project, and an ad hoc caller', async () => {
    const { h, manager, plan } = setup();
    await expect(h.service.factorySpawn(manager.id, { factoryId: 'other', planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' })).rejects.toThrow(/cannot spawn into/);
    const loner = h.service.spawnCli('claude-code', h.workDir, 'Loner', {});
    await expect(h.service.factorySpawn(loner.id, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' })).rejects.toThrow(/Only a factory manager or sequence manager spawns/);
    await expect(h.service.factorySpawn(manager.id, { planId: 'P-9999', roleId: 'worker', cliTypeId: 'claude-code' })).rejects.toThrow(/Plan not found/);
    await expect(h.service.factorySpawn(undefined, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' })).rejects.toThrow(/from a session/);
  });

  it('rolls the worktree, branch and project directory back when the process cannot start', async () => {
    const { h, plan, spawnWorker } = setup();
    h.ptyManager.spawn.mockImplementationOnce(() => { throw new Error('pty exploded'); });
    await expect(spawnWorker()).rejects.toThrow(/pty exploded/);
    const branch = `${plan.humanId}-add-the-feature`;
    expect(existsSync(worktreePathFor(h.workDir, branch))).toBe(false);
    expect(await branchExists(h.workDir, branch)).toBe(false);
    expect(h.projectStore.getById(h.project.id)?.alternatePaths ?? []).toHaveLength(0);
    await expect(spawnWorker()).resolves.toBeDefined();
  });
});

describe('slugify', () => {
  it('makes a short, git-safe slug', () => {
    expect(slugify('Add the Feature!')).toBe('add-the-feature');
    expect(slugify('  ../../etc/passwd  ')).toBe('etc-passwd');
    expect(slugify('???')).toBe('work');
    expect(slugify('x'.repeat(100)).length).toBe(40);
  });
});
