/** Closing a factory: the shared close rule, factory_close_check and factory_delete, against real temp git repositories. */
import { describe, expect, it, vi } from 'vitest';
import { closeReadiness, type CloseFacts } from '../../src/session/factory-close.js';
import { branchExists } from '../../src/session/factory-git.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFactoryHarness, sh, team, trunkTeam, spawnBranchedSm, spawnSm } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 });

const clean: CloseFacts = { liveMembers: [], worktrees: [], unmergedBranches: [], openAsks: [], activePlans: [], failedPushes: 0, queuedPlans: [] };
const factory = { id: 'f1', targetBranch: 'main', paused: true };
const failing = (facts: Partial<CloseFacts>) => closeReadiness(factory, { ...clean, ...facts }).checks.filter(c => !c.ok).map(c => c.id);

describe('closeReadiness', () => {
  it('passes on clean facts, and each fact fails exactly its own check', () => {
    expect(closeReadiness(factory, clean)).toMatchObject({ ok: true, warnings: [] });
    expect(failing({ liveMembers: ['SM (sequence-manager)'] })).toEqual(['liveMembers']);
    expect(failing({ worktrees: ['/w/P-1-a'] })).toEqual(['unmergedWork']);
    expect(failing({ unmergedBranches: ['P-1-a'] })).toEqual(['unmergedWork']);
    expect(failing({ openAsks: ['SM'] })).toEqual(['openAsks']);
    expect(failing({ activePlans: ['P-1 (review)'] })).toEqual(['activePlans']);
    expect(failing({ failedPushes: 2 })).toEqual(['failedPushes']);
  });

  it('fails closed on a git error, and warnings never block', () => {
    const readiness = closeReadiness({ ...factory, paused: false }, { ...clean, gitError: 'git merge-base failed: boom', queuedPlans: ['P-7'] });
    expect(readiness.ok).toBe(false);
    expect(readiness.checks.find(c => c.id === 'unmergedWork')).toMatchObject({ ok: false, detail: expect.stringContaining('boom') });
    expect(readiness.warnings.map(w => w.id)).toEqual(['queuedPlans', 'notPaused']);
    expect(closeReadiness({ ...factory, paused: false }, { ...clean, queuedPlans: ['P-7'] }).ok).toBe(true);
  });
});

/** A factory with only its manager live, one sequence and one queued plan. */
function quiet() {
  const h = makeFactoryHarness({ git: true });
  const f = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main', pushToRemote: false });
  const fm = h.service.spawnCli('claude-code', h.workDir, 'Boss', { roleId: 'factory-manager', factoryId: f.id });
  const sequence = h.planManager.createSequence(h.workDir, 'Calc');
  const plan = h.planManager.create(h.workDir, 'Add', 'x');
  h.planManager.assignSequence(plan.id, sequence.id);
  h.factories.addSequence(f.id, sequence.id);
  return { h, f, fm, sequence, plan };
}

describe('factory_delete / factory_close_check', () => {
  it('refuses a busy factory with every failing reason and keeps it', async () => {
    const { h, factory: f, fm, plan } = await team();
    h.planManager.assignSequence(plan.id, h.planManager.createSequence(h.workDir, 'Checkout').id);
    const check = await h.service.factoryCloseCheck(f.id);
    expect(check.checks.filter(c => !c.ok).map(c => c.id)).toEqual(['liveMembers', 'unmergedWork', 'activePlans']);
    await expect(h.service.deleteFactory(undefined, f.id)).rejects.toThrow(/liveMembers: .*unmergedWork: .*activePlans:/);
    expect(h.factories.get(f.id)).toBeDefined();
    expect(h.sessions.has(fm.id)).toBe(true);
  });

  it('refuses every caller inside the factory, its own manager included', async () => {
    const { h, f, fm } = quiet();
    const attached = h.service.spawnCli('claude-code', h.workDir, 'Helper');
    h.service.factoryAttach(undefined, attached.id, f.id);
    for (const caller of [fm.id, attached.id]) await expect(h.service.deleteFactory(caller, f.id)).rejects.toThrow(/inside a factory/);
    expect(h.factories.get(f.id)).toBeDefined();
  });

  it('when ready: warns, closes the manager, deletes the record, keeps plans, sequences and merged branches', async () => {
    const { h, f, fm, sequence, plan } = quiet();
    sh(h.workDir, 'branch', `${plan.humanId}-add`); // merged: no commits of its own
    const check = await h.service.factoryCloseCheck(f.id);
    expect(check).toMatchObject({ ok: true });
    expect(check.warnings.map(w => w.id)).toEqual(['queuedPlans', 'notPaused']);

    const outsider = h.service.spawnCli('claude-code', h.workDir, 'Planner');
    await expect(h.service.deleteFactory(outsider.id, f.id)).resolves.toEqual({ ok: true, closedSessionIds: [fm.id] });
    expect(h.sessions.has(fm.id)).toBe(false);
    expect(h.factories.get(f.id)).toBeNull();
    expect(h.planManager.getItem(plan.id)).toBeTruthy();
    expect(h.planManager.getSequence(sequence.id)).toBeTruthy();
    expect(await branchExists(h.workDir, `${plan.humanId}-add`)).toBe(true);
  });

  it('a plan branch with commits missing from the target blocks; a check scoped to another sequence ignores it', async () => {
    const { h, f, plan } = quiet();
    const branch = `${plan.humanId}-add`;
    sh(h.workDir, 'checkout', '-q', '-b', branch);
    sh(h.workDir, 'commit', '-q', '--allow-empty', '-m', 'work');
    sh(h.workDir, 'checkout', '-q', 'main');
    expect((await h.service.factoryCloseCheck(f.id)).checks.find(c => c.id === 'unmergedWork')).toMatchObject({ ok: false, detail: expect.stringContaining(branch) });
    const other = h.planManager.createSequence(h.workDir, 'Other');
    expect(await h.service.factoryCloseCheck(f.id, other.id)).toMatchObject({ ok: true, sequenceId: other.id });
  });

  it('fails closed when git cannot answer (target branch missing)', async () => {
    const { h, f, plan } = quiet();
    sh(h.workDir, 'branch', `${plan.humanId}-add`);
    h.factories.update(f.id, { targetBranch: 'gone' });
    const work = (await h.service.factoryCloseCheck(f.id)).checks.find(c => c.id === 'unmergedWork');
    expect(work).toMatchObject({ ok: false, detail: expect.stringMatching(/Could not check/) });
  });

  it('an open ask and a failed push each block', async () => {
    const { h, f, fm } = quiet();
    h.factories.setPending(f.id, { sessionId: fm.id, roleId: 'factory-manager', question: 'Which DB?', at: Date.now() });
    h.factories.recordMerge(f.id, { state: 'merged', from: 'S-a', into: 'main', sha: 'abc', push: 'failed', at: Date.now() });
    const checks = (await h.service.factoryCloseCheck(f.id)).checks;
    expect(checks.find(c => c.id === 'openAsks')).toMatchObject({ ok: false, detail: expect.stringContaining('Boss') });
    expect(checks.find(c => c.id === 'failedPushes')).toMatchObject({ ok: false });
  });
});

/** P-2597: factory_remove_sequence, the close rule scoped to one sequence. */
describe('factory_remove_sequence', () => {
  /** The sequence manager of a sequence from before the trunk model: on its own S-calc branch. */
  async function withSequenceManager() {
    const q = quiet();
    const sm = await spawnBranchedSm(q.h, q.fm.id, 'Calc');
    return { ...q, sm };
  }

  it('finds a trunk-model sequence manager by its recorded sequence, though the title changed, and has no branch to remove', async () => {
    const { h, f, fm, sequence } = quiet();
    const sm = await spawnSm(h, fm.id, 'Calc');
    h.planManager.updateSequence(sequence.id, { title: 'Renamed' });
    expect(await h.service.factoryCloseCheck(f.id, sequence.id)).toMatchObject({ ok: true });
    await expect(h.service.factoryRemoveSequence(fm.id, f.id, sequence.id))
      .resolves.toMatchObject({ closedSessionIds: [sm.sessionId], steps: [], leftBehind: [], notes: [] });
    expect(h.sessions.has(sm.sessionId)).toBe(false);
  });

  it('the live sequence manager and its merged S-* worktree pass the scoped check; an unmerged S-* branch fails', async () => {
    const { h, f, sequence, sm } = await withSequenceManager();
    expect(await h.service.factoryCloseCheck(f.id, sequence.id)).toMatchObject({ ok: true });
    sh(sm.worktree!.path, 'commit', '-q', '--allow-empty', '-m', 'sm work');
    const check = await h.service.factoryCloseCheck(f.id, sequence.id);
    expect(check.checks.filter(c => !c.ok).map(c => c.id)).toEqual(['unmergedWork']);
    expect(check.checks.find(c => c.id === 'unmergedWork')?.detail).toContain('S-calc');
  });

  it('refuses while a worker of the sequence manager is live, and keeps everything', async () => {
    const { h, f, fm, sequence, plan, sm } = await withSequenceManager();
    await h.service.factorySpawn(sm.sessionId, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' });
    await expect(h.service.factoryRemoveSequence(fm.id, f.id, sequence.id)).rejects.toThrow(/liveMembers: .*worker/);
    expect(h.sessions.has(sm.sessionId)).toBe(true);
    expect(h.factories.get(f.id)?.sequenceIds).toContain(sequence.id);
  });

  it('refuses other members of the factory, its sequence manager included', async () => {
    const { h, f, sequence, sm } = await withSequenceManager();
    await expect(h.service.factoryRemoveSequence(sm.sessionId, f.id, sequence.id)).rejects.toThrow(/may not remove/);
  });

  it('when ready: closes the sequence manager, removes its worktree and branch, unlinks, keeps plans and the sequence', async () => {
    const { h, f, fm, sequence, plan, sm } = await withSequenceManager();
    const result = await h.service.factoryRemoveSequence(fm.id, f.id, sequence.id);
    expect(result).toMatchObject({ ok: true, closedSessionIds: [sm.sessionId], leftBehind: [] });
    expect(h.sessions.has(sm.sessionId)).toBe(false);
    expect(await branchExists(h.workDir, 'S-calc')).toBe(false);
    expect(h.factories.get(f.id)?.sequenceIds ?? []).not.toContain(sequence.id);
    expect(h.planManager.getItem(plan.id)).toBeTruthy();
    expect(h.planManager.getSequence(sequence.id)).toBeTruthy();
  });
});

describe('factory_remove_sequence manager match', () => {
  it('finds a sequence manager by the plans its workers hold; with none it still unlinks and says so', async () => {
    const { h, factory: f, fm, plan, sm } = await team();
    const sequence = h.planManager.createSequence(h.workDir, 'Payments'); // title does not match S-checkout
    h.planManager.assignSequence(plan.id, sequence.id);
    h.factories.addSequence(f.id, sequence.id);
    await expect(h.service.factoryRemoveSequence(fm.id, f.id, sequence.id)).rejects.toThrow(/liveMembers: .*worker/);
    expect((await h.service.factoryCloseCheck(f.id, sequence.id)).checks.find(c => c.id === 'liveMembers')?.detail).not.toContain('sequence-manager');
    expect(sm).toBeTruthy();

    const { h: h2, f: f2, fm: fm2, sequence: s2 } = quiet();
    await expect(h2.service.factoryRemoveSequence(fm2.id, f2.id, s2.id)).resolves.toMatchObject({ closedSessionIds: [], notes: [expect.stringMatching(/no sequence manager found/)] });
    expect(h2.factories.get(f2.id)?.sequenceIds ?? []).not.toContain(s2.id);
  });
});

describe('force close (desktop only)', () => {
  async function busy() {
    const t = await trunkTeam();
    const sequenceId = t.h.factories.get(t.factory.id)!.sequenceIds![0];
    t.h.planManager.assignSequence(t.plan.id, sequenceId);
    t.h.planManager.setState(t.plan.id, 'review');
    return { ...t, sequenceId };
  }

  it('skips every check: closes all members, review goes back to coding, keeps the work; the next spawn reuses it', async () => {
    const { h, factory: f, fm, sm, worker, plan, sequenceId } = await busy();
    const result = await h.service.forceCloseFactory(f.id, false);
    expect(new Set(result.closedSessionIds)).toEqual(new Set([fm.id, sm.sessionId, worker.sessionId]));
    expect(result.resetPlans).toEqual([plan.humanId]);
    expect(h.planManager.getItem(plan.id)?.status).toBe('coding');
    expect(h.factories.get(f.id)).toBeNull();
    expect(await branchExists(h.workDir, worker.worktree!.branch)).toBe(true);

    const again = h.factories.create({ projectId: h.project.id, name: 'Beta', targetBranch: 'main', pushToRemote: false });
    h.factories.addSequence(again.id, sequenceId);
    const fm2 = h.service.spawnCli('claude-code', h.workDir, 'FM2', { roleId: 'factory-manager', factoryId: again.id });
    const respawned = await h.service.factorySpawn(fm2.id, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' });
    expect(respawned.worktree).toMatchObject({ path: worker.worktree!.path, branch: worker.worktree!.branch });
    expect(readFileSync(join(respawned.worktree!.path, 'cart.txt'), 'utf8')).toBe('cart\n');
    expect(h.sessions.get(respawned.sessionId)?.factoryBaseSha).toBe(sh(h.workDir, 'rev-parse', 'main'));
  });

  it('with discard: removes the worktrees and deletes the branches', async () => {
    const { h, factory: f, worker } = await busy();
    const result = await h.service.forceCloseFactory(f.id, true);
    expect(result.leftBehind).toEqual([]);
    expect(existsSync(worker.worktree!.path)).toBe(false);
    expect(await branchExists(h.workDir, worker.worktree!.branch)).toBe(false);
  });
});
