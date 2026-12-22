/** factory_spawn against a real temp git repository and a real PlanManager. */
import { describe, expect, it, vi } from 'vitest';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { HARD_DENY_TOOLS } from '../../src/mcp/peer/inbound-call-gate.js';
import { slugify } from '../../src/mcp/services/helm-factory-service.js';
import { branchExists, worktreePathFor, worktreeRegistered } from '../../src/session/factory-git.js';
import { normalizeProjectPath as norm } from '../../src/session/project-identity.js';
import { commit, makeFactoryHarness, sh, spawnBranchedSm, spawnSm } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Real git repositories: slow under a loaded full-suite run.
vi.setConfig({ testTimeout: 60_000 });

/** A factory with a factory manager, one sequence manager under it, and one ready plan, in a real repo. */
async function setup(factoryOptions: { maxWorkers?: number } = {}) {
  const h = makeFactoryHarness({ git: true });
  const factory = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main', pushToRemote: false, ...factoryOptions });
  const fm = h.service.spawnCli('claude-code', h.workDir, 'FM', { roleId: 'factory-manager', factoryId: factory.id });
  const sm = await spawnSm(h, fm.id, 'Checkout flow');
  const plan = h.planManager.create(h.workDir, 'Add the Feature!', 'do it');
  const deps: McpToolDispatcherDeps = { service: h.service, setPlanStateWithValidation: () => ({}), completePlanWithValidation: () => ({}) };
  const call = (sessionId: string, args: Record<string, unknown>) => callMcpTool(deps, 'factory_spawn', args, { sessionId });
  const spawnWorker = (planId = plan.humanId!, extra: Record<string, unknown> = {}) =>
    h.service.factorySpawn(sm.sessionId, { planId, roleId: 'worker', cliTypeId: 'claude-code', ...extra });
  return { h, factory, fm, sm, plan, call, spawnWorker };
}

describe('factory_spawn: helper', () => {
  const task = { roleId: 'helper', cliTypeId: 'claude-code', stallReason: 'Build is blocked', prompt: 'Recover the build' };

  it('requires the owning FM, blocker and task, and shares worker capacity without worker restrictions', async () => {
    const { h, factory, fm, sm, call, spawnWorker } = await setup({ maxWorkers: 1 });
    await expect(h.service.factorySpawn(sm.sessionId, task)).rejects.toThrow(/factory manager/);
    await expect(h.service.factorySpawn(fm.id, { ...task, stallReason: ' ' })).rejects.toThrow(/stallReason/);
    await expect(h.service.factorySpawn(fm.id, { ...task, prompt: '' })).rejects.toThrow(/prompt/);
    const result = await call(fm.id, task) as { sessionId: string };
    const helper = h.sessions.get(result.sessionId)!;
    expect(helper).toMatchObject({ helperForFactoryId: factory.id, reportsTo: fm.id, hidden: false });
    expect(helper.factoryRoleId).toBeUndefined();
    expect(helper.factoryId).toBeUndefined();
    expect(helper.factoryBranch).toBeUndefined();
    await expect(spawnWorker()).rejects.toThrow(/maxWorkers/);
  });

  it('closes only settled helpers before expiry and respects a new prompt', async () => {
    const { h, fm, sm } = await setup();
    const { sessionId } = await h.service.factorySpawn(fm.id, task);
    const helper = h.sessions.get(sessionId)!;
    vi.useFakeTimers();
    try {
      h.service.startIdleSequenceManagerReaper();
      Object.assign(helper, { lastPromptAt: Date.now() - 3_580_000, activityLevel: 'idle' });
      Object.assign(h.sessions.get(sm.sessionId)!, { lastPromptAt: helper.lastPromptAt, activityLevel: 'idle' });
      vi.advanceTimersByTime(5_000);
      expect(h.sessions.has(sessionId)).toBe(true);
      helper.activityLevel = 'active';
      vi.advanceTimersByTime(5_000);
      expect(h.sessions.has(sessionId)).toBe(true);
      helper.activityLevel = 'inactive';
      helper.lastPromptAt = Date.now();
      vi.advanceTimersByTime(5_000);
      expect(h.sessions.has(sessionId)).toBe(true);
      helper.lastPromptAt -= 3_580_000;
      vi.advanceTimersByTime(5_000);
      expect(h.sessions.has(sessionId)).toBe(false);
      expect(h.sessions.has(sm.sessionId)).toBe(true);
    } finally {
      h.service.dispose();
      vi.useRealTimers();
    }
  });
});

describe('factory_spawn: a worker', () => {
  it('gets a worktree P-<plan>-<slug> cut from the target branch, and works in it', async () => {
    const { h, factory, sm, plan, spawnWorker } = await setup();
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
      factoryRoleId: 'worker', factoryId: factory.id, createdBySessionId: sm.sessionId, reportsTo: sm.sessionId, currentPlanId: plan.id,
    });
    expect(h.projectStore.getById(h.project.id)?.alternatePaths?.map(norm)).toContain(norm(path));
  });

  it('still gets its own worktree and claims its plan when its role is widened to write:any (regression)', async () => {
    const { h, plan, spawnWorker } = await setup();
    h.roles.set({ ...h.roles.get('worker')!, write: 'any' });
    const result = await spawnWorker();

    const branch = `${plan.humanId}-add-the-feature`;
    expect(result.worktree).toMatchObject({ branch, baseBranch: 'main' });
    expect(sh(result.worktree!.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(branch);
    expect(h.sessions.get(result.sessionId)).toMatchObject({ factoryBranch: branch, currentPlanId: plan.id });
  });

  it('is never hidden: a factory member lives in its factory tree, which a hidden row would break', async () => {
    const { h, sm, spawnWorker } = await setup();
    const worker = await spawnWorker();
    expect(h.sessions.get(sm.sessionId)).not.toHaveProperty('hidden');
    expect(h.sessions.get(worker.sessionId)).not.toHaveProperty('hidden');
  });

  it('goes through the MCP dispatcher with the caller as superior', async () => {
    const { h, sm, plan, call } = await setup();
    const result = await call(sm.sessionId, { planId: plan.humanId, roleId: 'worker', cliTypeId: 'claude-code' }) as { sessionId: string };
    expect(h.sessions.get(result.sessionId)?.createdBySessionId).toBe(sm.sessionId);
    expect(HARD_DENY_TOOLS.has('factory_spawn')).toBe(true);
  });
});

describe('factory_spawn: the trunk model', () => {
  it('starts a sequence manager in the main checkout with no branch or worktree, and records its sequence', async () => {
    const { h, factory, fm, sm } = await setup();
    const sequence = h.planManager.getSequencesForDirectory(h.workDir).find(s => s.title === 'Checkout flow')!;
    expect(sm.worktree).toBeUndefined();
    const row = h.sessions.get(sm.sessionId)!;
    expect(row).toMatchObject({ factoryRoleId: 'sequence-manager', createdBySessionId: fm.id, reportsTo: fm.id, factorySequenceId: sequence.id });
    expect(row.factoryBranch).toBeUndefined();
    expect(norm(row.workingDir)).toBe(norm(h.workDir));
    expect(await branchExists(h.workDir, 'S-checkout-flow')).toBe(false);
    expect(h.factories.get(factory.id)?.sequenceIds).toContain(sequence.id);
    expect(h.service.factorySummary()[0].members.find(m => m.sessionId === sm.sessionId)?.sequenceId).toBe(sequence.id);
  });

  it('keeps cutting workers from the S- branch of a sequence manager from before the trunk model', async () => {
    const { h, fm, plan } = await setup();
    const old = await spawnBranchedSm(h, fm.id, 'Old style');
    commit(old.worktree.path, 'seq.txt', 'seq work\n');
    const worker = await h.service.factorySpawn(old.sessionId, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' });
    expect(worker.worktree).toMatchObject({ branch: `${plan.humanId}-add-the-feature`, baseBranch: 'S-old-style' });
    expect(existsSync(join(worker.worktree!.path, 'seq.txt'))).toBe(true);
    // Its sequence is taken, though only its branch name says so.
    await expect(spawnSm(h, fm.id, 'Old style')).rejects.toThrow(/already has a sequence manager/);
  });

  it('takes the sequence by id or title, and refuses an unknown or ambiguous one', async () => {
    const { h, fm } = await setup();
    const spawn = (sequence: string) => h.service.factorySpawn(fm.id, { roleId: 'sequence-manager', sequence, cliTypeId: 'claude-code' });
    await expect(spawn('No such thing')).rejects.toThrow(/does not exist in this factory's project/);
    const a = h.planManager.createSequence(h.workDir, 'Twin');
    h.planManager.createSequence(h.workDir, 'twin');
    await expect(spawn('Twin')).rejects.toThrow(/2 sequences are titled "Twin"/);
    const sm = await spawn(a.id);
    expect(h.sessions.get(sm.sessionId)).toMatchObject({ factorySequenceId: a.id, name: 'Twin' });
  });

  it('needs a sequence name for a sequence manager and a plan for a worker', async () => {
    const { h, fm, sm } = await setup();
    await expect(h.service.factorySpawn(fm.id, { roleId: 'sequence-manager', cliTypeId: 'claude-code' })).rejects.toThrow(/pass sequence/);
    await expect(h.service.factorySpawn(sm.sessionId, { roleId: 'worker', cliTypeId: 'claude-code' })).rejects.toThrow(/pass planId/);
  });

  it('keeps the factory manager the root: it is made with session_create, never factory_spawn', async () => {
    const { h, fm } = await setup();
    await expect(h.service.factorySpawn(fm.id, { roleId: 'factory-manager', cliTypeId: 'claude-code' })).rejects.toThrow(/root of its factory/);
  });

  it('names an unnamed factory manager after its factory, not its CLI type (the New factory form and session_create)', async () => {
    const { h, factory, sm } = await setup();
    const unnamed = await h.service.createSession(undefined, { cliType: 'claude-code', dirPath: h.workDir, roleId: 'factory-manager', factoryId: factory.id });
    expect(h.sessions.get(unnamed.id)?.name).toBe('Alpha');
    const named = h.service.spawnCli('claude-code', h.workDir, 'Boss', { roleId: 'factory-manager', factoryId: factory.id });
    expect(h.sessions.get(named.id)?.name).toBe('Boss');
    expect(h.sessions.get(sm.sessionId)?.name).not.toMatch(/^FM /);
  });
});

describe('factory_spawn: the chain of command is FM -> SM -> worker/reviewer', () => {
  it('lets the factory manager start only sequence managers', async () => {
    const { h, fm, plan } = await setup();
    await expect(h.service.factorySpawn(fm.id, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' })).rejects.toThrow(/only sequence managers/);
    await expect(h.service.factorySpawn(fm.id, { planId: plan.humanId!, roleId: 'reviewer', cliTypeId: 'claude-code' })).rejects.toThrow(/only sequence managers/);
    expect(await branchExists(h.workDir, `${plan.humanId}-add-the-feature`)).toBe(false);
  });

  it('lets a sequence manager start only workers and reviewers', async () => {
    const { h, sm } = await setup();
    await expect(spawnSm(h, sm.sessionId, 'Nested')).rejects.toThrow(/only workers and reviewers/);
    expect(await branchExists(h.workDir, 'S-nested')).toBe(false);
  });
});

describe('factory_spawn: a factory manager runs a single sequence itself', () => {
  function bareFactory() {
    const h = makeFactoryHarness({ git: true });
    const factory = h.factories.create({ projectId: h.project.id, name: 'Solo', targetBranch: 'main', pushToRemote: false });
    const fm = h.service.spawnCli('claude-code', h.workDir, 'FM', { roleId: 'factory-manager', factoryId: factory.id });
    const plan = h.planManager.create(h.workDir, 'Add the Feature!', 'do it');
    return { h, factory, fm, plan };
  }

  it('starts a worker straight off the target branch when there is no sequence manager', async () => {
    const { h, fm, plan } = bareFactory();
    const worker = await h.service.factorySpawn(fm.id, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' });
    expect(worker.worktree).toMatchObject({ baseBranch: 'main' });
    expect(h.sessions.get(worker.sessionId)).toMatchObject({ createdBySessionId: fm.id, reportsTo: fm.id });
  });

  it('is refused once the factory has two sequences', async () => {
    const { h, factory, fm, plan } = bareFactory();
    h.factories.addSequence(factory.id, 'seq-a');
    h.factories.addSequence(factory.id, 'seq-b');
    await expect(h.service.factorySpawn(fm.id, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' })).rejects.toThrow(/only sequence managers/);
  });

  it('hands its workers to the first sequence manager it starts, and starts no more workers itself', async () => {
    const { h, fm, plan } = bareFactory();
    const worker = await h.service.factorySpawn(fm.id, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' });
    const sm = await spawnSm(h, fm.id, 'Checkout flow');
    expect(h.sessions.get(worker.sessionId)).toMatchObject({ createdBySessionId: sm.sessionId, reportsTo: sm.sessionId });
    const other = h.planManager.create(h.workDir, 'Another', 'do it');
    await expect(h.service.factorySpawn(fm.id, { planId: other.humanId!, roleId: 'worker', cliTypeId: 'claude-code' })).rejects.toThrow(/only sequence managers/);
  });
});

describe('factory_spawn: other roles', () => {
  it('will not spawn an adhoc session (that is session_create)', async () => {
    const { h, sm, plan } = await setup();
    await expect(h.service.factorySpawn(sm.sessionId, { planId: plan.humanId!, roleId: 'adhoc', cliTypeId: 'claude-code' })).rejects.toThrow(/session_create/);
  });
});

describe('factory_spawn: refusals leave nothing behind', () => {
  it('refuses an archived plan before creating a worktree, branch or session', async () => {
    const { h, plan, sm } = await setup();
    const branch = `${plan.humanId}-${slugify(plan.title)}`;
    const path = worktreePathFor(h.workDir, branch);
    const sessionIds = h.sessionManager.getAllSessions().map(session => session.id);
    expect(h.planManager.delete(plan.id)).toBe(true);

    await expect(h.service.factorySpawn(sm.sessionId, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' }))
      .rejects.toThrow(/archived/);

    expect(h.sessionManager.getAllSessions().map(session => session.id)).toEqual(sessionIds);
    expect(existsSync(path)).toBe(false);
    expect(await branchExists(h.workDir, branch)).toBe(false);
  });

  it('refuses to start a sequence manager for an archived sequence before creating a session', async () => {
    const { h, fm } = await setup();
    const sequence = h.planManager.createSequence(h.workDir, 'Dormant');
    const sessionIds = h.sessionManager.getAllSessions().map(session => session.id);
    expect(h.planManager.deleteSequence(sequence.id)).toBe(true);

    await expect(h.service.factorySpawn(fm.id, { roleId: 'sequence-manager', sequence: sequence.id, cliTypeId: 'claude-code' }))
      .rejects.toThrow(/archived/);

    expect(h.sessionManager.getAllSessions().map(session => session.id)).toEqual(sessionIds);
  });

  it('resolves an archived sequence id before a live sequence title with the same text', async () => {
    const { h, fm } = await setup();
    const archived = h.planManager.createSequence(h.workDir, 'Retired');
    const live = h.planManager.createSequence(h.workDir, archived.id);
    const sessionIds = h.sessionManager.getAllSessions().map(session => session.id);
    expect(h.planManager.deleteSequence(archived.id)).toBe(true);

    await expect(h.service.factorySpawn(fm.id, { roleId: 'sequence-manager', sequence: archived.id, cliTypeId: 'claude-code' }))
      .rejects.toThrow(/archived/);

    expect(h.sessionManager.getAllSessions().map(session => session.id)).toEqual(sessionIds);
    expect(h.planManager.getSequence(live.id)?.title).toBe(archived.id);
  });

  it('rolls back a worktree when its plan is archived before the session starts', async () => {
    const { h, plan, sm } = await setup();
    const branch = `${plan.humanId}-${slugify(plan.title)}`;
    const path = worktreePathFor(h.workDir, branch);
    const sessionIds = h.sessionManager.getAllSessions().map(session => session.id);
    const ptySpawnCount = h.ptyManager.spawn.mock.calls.length;
    const addDirectory = h.projectStore.addDirectory.bind(h.projectStore);
    vi.spyOn(h.projectStore, 'addDirectory').mockImplementation((projectId, dirPath) => {
      addDirectory(projectId, dirPath);
      expect(h.planManager.delete(plan.id)).toBe(true);
    });

    await expect(h.service.factorySpawn(sm.sessionId, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' }))
      .rejects.toThrow(/archived/);

    expect(h.sessionManager.getAllSessions().map(session => session.id)).toEqual(sessionIds);
    expect(h.ptyManager.spawn).toHaveBeenCalledTimes(ptySpawnCount);
    expect(existsSync(path)).toBe(false);
    expect(await branchExists(h.workDir, branch)).toBe(false);
    expect(h.projectStore.getById(h.project.id)?.alternatePaths ?? []).not.toContain(path);
  });

  it('refuses a caller whose role cannot spawn', async () => {
    const { h, plan, spawnWorker } = await setup();
    const worker = await spawnWorker();
    await expect(h.service.factorySpawn(worker.sessionId, { planId: plan.humanId!, roleId: 'reviewer', cliTypeId: 'claude-code' })).rejects.toThrow(/may not create sessions/);
  });

  it('refuses beyond maxWorkers, counting workers only', async () => {
    const { h, fm, factory, sm, plan, spawnWorker } = await setup({ maxWorkers: 1 });
    const worker = await spawnWorker();
    await h.service.factorySpawn(sm.sessionId, { planId: plan.humanId!, roleId: 'reviewer', cliTypeId: 'claude-code', reviewOf: worker.sessionId });
    const second = h.planManager.create(h.workDir, 'Second', 'x');
    await expect(spawnWorker(second.humanId!)).rejects.toThrow(/1 of 1 workers/);
    expect(await branchExists(h.workDir, `${second.humanId}-second`)).toBe(false);
    h.service.updateFactory(fm.id, factory.id, { maxWorkers: 2 });
    await spawnWorker(second.humanId!);
    h.service.updateFactory(fm.id, factory.id, { maxWorkers: 1 });
    const third = h.planManager.create(h.workDir, 'Third', 'x');
    await expect(spawnWorker(third.humanId!)).rejects.toThrow(/2 of 1 workers/);
  });

  it('refuses a sequence another factory\'s sequence manager already runs', async () => {
    const { h } = await setup();
    const other = h.factories.create({ projectId: h.project.id, name: 'Beta', targetBranch: 'main' });
    const otherManager = h.service.spawnCli('claude-code', h.workDir, 'Manager 2', { roleId: 'factory-manager', factoryId: other.id });
    await expect(spawnSm(h, otherManager.id, 'Checkout flow')).rejects.toThrow(/already has a sequence manager/);
    expect([...h.sessions.values()].filter(s => s.factoryRoleId === 'sequence-manager')).toHaveLength(1);
  });

  it('refuses another factory, a plan of another project, and an ad hoc caller', async () => {
    const { h, sm, plan } = await setup();
    await expect(h.service.factorySpawn(sm.sessionId, { factoryId: 'other', planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' })).rejects.toThrow(/cannot spawn into/);
    const loner = h.service.spawnCli('claude-code', h.workDir, 'Loner', {});
    await expect(h.service.factorySpawn(loner.id, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' })).rejects.toThrow(/Only a factory manager or sequence manager spawns/);
    await expect(h.service.factorySpawn(sm.sessionId, { planId: 'P-9999', roleId: 'worker', cliTypeId: 'claude-code' })).rejects.toThrow(/Plan not found/);
    await expect(h.service.factorySpawn(undefined, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' })).rejects.toThrow(/from a session/);
  });

  it('rolls the worktree, branch and project directory back when the process cannot start', async () => {
    const { h, plan, spawnWorker } = await setup();
    const dirsBefore = h.projectStore.getById(h.project.id)?.alternatePaths?.length ?? 0;
    h.ptyManager.spawn.mockImplementationOnce(() => { throw new Error('pty exploded'); });
    await expect(spawnWorker()).rejects.toThrow(/pty exploded/);
    const branch = `${plan.humanId}-add-the-feature`;
    expect(existsSync(worktreePathFor(h.workDir, branch))).toBe(false);
    expect(await branchExists(h.workDir, branch)).toBe(false);
    expect(h.projectStore.getById(h.project.id)?.alternatePaths?.length ?? 0).toBe(dirsBefore);
    await expect(spawnWorker()).resolves.toBeDefined();
  });
});

describe('factory_spawn: a role on a CLI that cannot enforce it starts, and says so', () => {
  it('spawns a worker on a CLI type without hooks, records none, and creates the worktree', async () => {
    const { h, sm, plan } = await setup();
    h.hooksInstalled.delete('claude-code');
    const worker = await h.service.factorySpawn(sm.sessionId, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' });
    expect(h.sessions.get(worker.sessionId)?.roleEnforcement).toBe('none');
    expect(existsSync(worker.worktree!.path)).toBe(true);
    expect(await branchExists(h.workDir, worker.worktree!.branch)).toBe(true);
  });

  it('records none for a CLI with neither hooks nor spawn arguments, and logs it', async () => {
    const { h, sm, spawnWorker } = await setup();
    const { logger } = await import('../../src/utils/logger.js');
    const worker = await spawnWorker();
    const reviewer = await h.service.factorySpawn(sm.sessionId, { roleId: 'reviewer', cliTypeId: 'copilot', reviewOf: worker.sessionId });
    expect(h.sessions.get(reviewer.sessionId)?.roleEnforcement).toBe('none');
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(expect.stringMatching(/role "reviewer" is NOT enforced on CLI type copilot/));
  });

  it('records nothing when the role is fully enforced (hooks installed)', async () => {
    const { h, sm, plan } = await setup();
    h.hooksInstalled.add('copilot');
    const worker = await h.service.factorySpawn(sm.sessionId, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'copilot' });
    expect(h.sessions.get(worker.sessionId)).not.toHaveProperty('roleEnforcement');
  });

  it('does the same for session_create with a role (a tool with no CLI at all gets none), and leaves ad hoc sessions alone', async () => {
    const { h, factory } = await setup();
    const deps: McpToolDispatcherDeps = { service: h.service, setPlanStateWithValidation: () => ({}), completePlanWithValidation: () => ({}) };
    const created = await callMcpTool(deps, 'session_create', { cliType: 'plain', dirPath: h.workDir, roleId: 'factory-manager', factoryId: factory.id }, {}) as { id: string };
    // The factory manager writes anywhere: nothing to enforce, so nothing is recorded.
    expect(h.sessions.get(created.id)).toMatchObject({ factoryRoleId: 'factory-manager' });
    expect(h.sessions.get(created.id)).not.toHaveProperty('roleEnforcement');
    const reviewer = await callMcpTool(deps, 'session_create', { cliType: 'plain', dirPath: h.workDir, roleId: 'reviewer' }, {}) as { id: string };
    expect(h.sessions.get(reviewer.id)).toMatchObject({ factoryRoleId: 'reviewer', roleEnforcement: 'none' });
    const plain = await callMcpTool(deps, 'session_create', { cliType: 'plain', dirPath: h.workDir }, {}) as { id: string };
    expect(h.sessions.get(plain.id)).not.toHaveProperty('roleEnforcement');
  });

  it('keeps the refusals that are not about CLI capability: chain of command and unknown roles', async () => {
    const { h, fm } = await setup();
    h.hooksInstalled.clear();
    await expect(h.service.factorySpawn(fm.id, { roleId: 'worker', planId: 'P-1', cliTypeId: 'claude-code' })).rejects.toThrow(/starts only sequence managers/);
    await expect(h.service.factorySpawn(fm.id, { roleId: 'janitor', cliTypeId: 'claude-code' })).rejects.toThrow(/Unknown role/);
  });
});

describe('factory_spawn: a codex worker', () => {
  it('starts unattended with no sandbox (hooks hold it to its worktree; Helm commits for it)', async () => {
    const { h, sm, plan } = await setup();
    const worker = await h.service.factorySpawn(sm.sessionId, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'codex' });
    const command = (h.ptyManager.spawn.mock.calls.at(-1) as unknown as [{ rawCommand: string }])[0].rawCommand;
    expect(command).toContain('sandbox_mode="danger-full-access"');
    expect(command).toContain('approval_policy="never"');
    expect(command).not.toContain('--add-dir');
    expect(worker.worktree).toBeDefined();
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

describe('factory_spawn: a reviewer works in the worktree of the worker it reviews (P-2586)', () => {
  async function reviewed() {
    const t = await setup();
    const worker = await t.spawnWorker();
    commit(worker.worktree!.path, 'feature.txt', 'feature\n');
    const review = (extra: Record<string, unknown> = {}) =>
      t.h.service.factorySpawn(t.sm.sessionId, { roleId: 'reviewer', cliTypeId: 'codex', reviewOf: worker.sessionId, ...extra });
    return { ...t, worker, review, branch: worker.worktree!.branch };
  }

  it('starts in the worker\'s worktree on its branch, and creates no review checkout', async () => {
    const { h, sm, worker, review, branch } = await reviewed();
    const result = await review();
    const session = h.sessions.get(result.sessionId)!;
    expect(session).toMatchObject({ factoryRoleId: 'reviewer', reportsTo: sm.sessionId });
    expect(norm(session.workingDir)).toBe(norm(worker.worktree!.path));
    expect(session.factoryBranch).toBeUndefined();
    expect(existsSync(worktreePathFor(h.workDir, `review-${branch}`))).toBe(false);
  });

  it('refuses a reviewer with no reviewOf, or one naming a session that is not your own worker, and leaves nothing behind', async () => {
    const { h, fm, sm, review } = await reviewed();
    const before = h.sessions.size;
    await expect(h.service.factorySpawn(sm.sessionId, { roleId: 'reviewer', cliTypeId: 'codex' })).rejects.toThrow(/reviewOf/);
    await expect(review({ reviewOf: fm.id })).rejects.toThrow(/reviewOf/);
    await expect(review({ reviewOf: 'no-such-session' })).rejects.toThrow(/reviewOf/);
    expect(h.sessions.size).toBe(before);
  });

  it('closes freely, and closing or crashing the reviewer leaves the worker\'s worktree and branch alone', async () => {
    const { h, worker, review, branch } = await reviewed();
    const first = await review();
    await expect(h.service.closeSession(first.sessionId)).resolves.toMatchObject({ ok: true });
    const second = await review();
    h.sessionManager.removeSession(second.sessionId, { force: true });
    await h.service.factorySwept();
    expect(existsSync(join(worker.worktree!.path, 'feature.txt'))).toBe(true);
    expect(await worktreeRegistered(h.workDir, worker.worktree!.path)).toBe(true);
    expect(sh(worker.worktree!.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(branch);
  });

  it('is not a branch to merge', async () => {
    const { h, sm, review } = await reviewed();
    const result = await review();
    await expect(h.service.factoryMerge(sm.sessionId, result.sessionId)).rejects.toThrow(/no recorded branch of its own/);
  });
});

