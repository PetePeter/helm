/** Closing a factory: the shared close rule, factory_close_check and factory_delete, against real temp git repositories. */
import { describe, expect, it, vi } from 'vitest';
import { closeReadiness, type CloseFacts } from '../../src/session/factory-close.js';
import { branchExists } from '../../src/session/factory-git.js';
import { makeFactoryHarness, sh, team } from './factory-harness.js';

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
  const fm = h.service.spawnCli('claude-code', h.workDir, 'FM', { roleId: 'factory-manager', factoryId: f.id });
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
    expect(checks.find(c => c.id === 'openAsks')).toMatchObject({ ok: false, detail: expect.stringContaining('FM') });
    expect(checks.find(c => c.id === 'failedPushes')).toMatchObject({ ok: false });
  });
});
