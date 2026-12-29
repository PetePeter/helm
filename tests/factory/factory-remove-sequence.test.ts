/** The X on a sequence's band (P-3396): one question, then the sequence leaves the factory, busy or not. Real temp git repositories. */
import { describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { branchExists } from '../../src/session/factory-git.js';
import type { SequenceRemovalQuestion } from '../../src/session/factory-close.js';
import { makeFactoryHarness, spawnBranchedSm, spawnSm, trunkTeam } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 });

const told = (question: SequenceRemovalQuestion) => ({ sessionIds: question.members.map(m => m.sessionId) });

/** FM -> SM -> worker on a plan of the sequence "Checkout"; the worker has a commit and an uncommitted file. */
async function busy() {
  const t = await trunkTeam();
  const sequenceId = t.h.factories.get(t.factory.id)!.sequenceIds![0];
  t.h.planManager.assignSequence(t.plan.id, sequenceId);
  writeFileSync(join(t.worker.worktree!.path, 'draft.txt'), 'not committed\n');
  const ask = () => t.h.service.factorySequenceRemovalQuestion(t.factory.id, sequenceId);
  const remove = (question: SequenceRemovalQuestion) => t.h.service.factoryRemoveSequenceConfirmed(t.factory.id, sequenceId, told(question));
  const listed = () => t.h.factories.get(t.factory.id)?.sequenceIds ?? [];
  return { ...t, sequenceId, ask, remove, listed };
}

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

describe('removing a sequence with the X', () => {
  it('nothing running: asks about nobody, unlinks, keeps the plan and tells the factory manager', async () => {
    const { h, f, fm, sequence, plan } = quiet();
    const question = await h.service.factorySequenceRemovalQuestion(f.id, sequence.id);
    expect(question).toMatchObject({ title: 'Calc', members: [], plans: [], staying: [] });
    await expect(h.service.factoryRemoveSequenceConfirmed(f.id, sequence.id, told(question))).resolves.toMatchObject({ removed: true, closedSessionIds: [], leftBehind: [] });
    expect(h.factories.get(f.id)?.sequenceIds ?? []).toEqual([]);
    expect(h.planManager.getItem(plan.id)).toBeTruthy();
    expect(h.sessions.has(fm.id)).toBe(true);
    await vi.waitFor(() => expect(h.delivered.some(d => d.sessionId === fm.id && /removed the sequence "Calc"/.test(d.text))).toBe(true));
  });

  it('busy: names who stops, closes them (a locked one too), keeps the uncommitted file, and the next worker gets it back', async () => {
    const { h, factory: f, fm, sm, worker, plan, sequenceId, ask, remove, listed } = await busy();
    h.planManager.setState(plan.id, 'review');
    h.sessionManager.updateSession(worker.sessionId, { locked: true });
    h.factories.setPending(f.id, { sessionId: sm.sessionId, roleId: 'sequence-manager', question: 'Which DB?', at: Date.now() });
    const question = await ask();
    expect(question.members.map(m => [m.sessionId, m.manager, m.locked])).toEqual([[sm.sessionId, true, false], [worker.sessionId, false, true]]);
    expect(question.plans).toEqual([plan.humanId]);

    const result = await remove(question);
    expect(result).toMatchObject({ removed: true, leftBehind: [] });
    expect([sm.sessionId, worker.sessionId].some(id => h.sessions.has(id))).toBe(false);
    expect(h.sessions.has(fm.id)).toBe(true);
    expect(h.planManager.getItem(plan.id)?.status).toBe('coding');
    expect(h.factories.get(f.id)?.asks ?? []).toEqual([]);
    expect(listed()).not.toContain(sequenceId);
    expect(await branchExists(h.workDir, worker.worktree!.branch)).toBe(true);

    h.factories.addSequence(f.id, sequenceId);
    const again = await h.service.factorySpawn(fm.id, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' });
    expect(again.worktree?.path).toBe(worker.worktree!.path);
    expect(readFileSync(join(again.worktree!.path, 'draft.txt'), 'utf8')).toBe('not committed\n');
  });

  it('never touches another sequence: its manager and worker keep running, also a worker of it under this manager', async () => {
    const { h, factory: f, fm, sm, ask, remove, listed } = await busy();
    const other = await spawnSm(h, fm.id, 'Search');
    const otherSequence = h.planManager.getSequencesForDirectory(h.workDir).find(s => s.title === 'Search')!.id;
    const spawnOther = async (caller: string, title: string) => {
      const plan = h.planManager.create(h.workDir, title, 'x');
      h.planManager.assignSequence(plan.id, otherSequence);
      return h.service.factorySpawn(caller, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' });
    };
    const theirs = await spawnOther(other.sessionId, 'Index');
    const strayed = await spawnOther(sm.sessionId, 'Rank');
    await expect(remove(await ask())).resolves.toMatchObject({ removed: true });
    for (const id of [other.sessionId, theirs.sessionId, strayed.sessionId, fm.id]) expect(h.sessions.has(id)).toBe(true);
    expect(listed()).toContain(otherSequence);
    expect(h.factories.get(f.id)).not.toBeNull();
  });

  it('a reviewer the factory manager started stops with the worker it reviews', async () => {
    const { h, f, fm, sequence, plan } = quiet();
    const worker = await h.service.factorySpawn(fm.id, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' });
    const reviewer = await h.service.factorySpawn(fm.id, { roleId: 'reviewer', reviewOf: worker.sessionId, cliTypeId: 'claude-code' });
    expect(h.planManager.getItem(plan.id)?.status).toBe('review');
    await h.service.factoryReview(reviewer.sessionId, 'pass', 'Direct FM review passed');
    expect(h.delivered).toContainEqual({ sessionId: fm.id, text: expect.stringContaining('Direct FM review passed') });
    const question = await h.service.factorySequenceRemovalQuestion(f.id, sequence.id);
    expect(new Set(question.members.map(m => m.sessionId))).toEqual(new Set([worker.sessionId, reviewer.sessionId]));
  });

  it('an attached session on one of its plans keeps running, is named, and its plan is not reset', async () => {
    const { h, f, sequence, plan } = quiet();
    const mine = h.service.spawnCli('claude-code', h.workDir, 'Mine');
    h.service.factoryAttach(undefined, mine.id, f.id);
    h.planManager.setState(plan.id, 'coding');
    h.planManager.setState(plan.id, 'review');
    h.sessionManager.updateSession(mine.id, { currentPlanId: plan.id });
    const question = await h.service.factorySequenceRemovalQuestion(f.id, sequence.id);
    expect(question).toMatchObject({ members: [], plans: [], staying: ['Mine'] });
    await expect(h.service.factoryRemoveSequenceConfirmed(f.id, sequence.id, told(question))).resolves.toMatchObject({ removed: true });
    expect(h.sessions.has(mine.id)).toBe(true);
    expect(h.planManager.getItem(plan.id)?.status).toBe('review');
  });

  it('a member that started after the question: nothing is closed and the question comes back with it', async () => {
    const { h, sm, worker, plan, sequenceId, ask, remove, listed } = await busy();
    const question = await ask();
    const late = h.planManager.create(h.workDir, 'Late', 'x');
    h.planManager.assignSequence(late.id, sequenceId);
    // Still starting when Remove is pressed: the removal waits for it, then sees it.
    const starting = h.service.factorySpawn(sm.sessionId, { planId: late.humanId!, roleId: 'worker', cliTypeId: 'claude-code' });
    const refused = await remove(question);
    const newcomer = (await starting).sessionId;
    expect(refused.removed).toBe(false);
    if (refused.removed) return;
    expect(refused.question.members.map(m => m.sessionId)).toContain(newcomer);
    for (const id of [sm.sessionId, worker.sessionId, newcomer]) expect(h.sessions.has(id)).toBe(true);
    expect(listed()).toContain(sequenceId);
    expect(h.planManager.getItem(plan.id)?.status).toBe('coding');
    await expect(remove(refused.question)).resolves.toMatchObject({ removed: true });
    expect(h.sessions.has(newcomer)).toBe(false);
  });

  it('a spawn that waits behind the removal is refused, so no worker is left on a removed sequence', async () => {
    const { h, factory: f, fm, sm, sequenceId, ask, remove, listed } = await busy();
    const next = h.planManager.create(h.workDir, 'Next', 'x');
    h.planManager.assignSequence(next.id, sequenceId);
    const question = await ask();
    const removing = remove(question);
    const byManager = h.service.factorySpawn(sm.sessionId, { planId: next.humanId!, roleId: 'worker', cliTypeId: 'claude-code' });
    const byFm = h.service.factorySpawn(fm.id, { roleId: 'sequence-manager', sequence: 'Checkout', cliTypeId: 'claude-code' });
    const outcomes = await Promise.allSettled([removing, byManager, byFm]);
    expect(outcomes[0]).toMatchObject({ status: 'fulfilled', value: { removed: true } });
    expect(outcomes[1]).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringMatching(/closed while this spawn was waiting/) }) });
    expect(outcomes[2]).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringMatching(/removed from the factory/) }) });
    expect([...h.sessions.values()].filter(s => s.factoryId === f.id).map(s => s.id)).toEqual([fm.id]);
    expect(listed()).not.toContain(sequenceId);
  });

  it('pressed twice: the second is refused and changes nothing', async () => {
    const { ask, remove } = await busy();
    const question = await ask();
    const [first, second] = await Promise.allSettled([remove(question), remove(question)]);
    expect(first).toMatchObject({ status: 'fulfilled', value: { removed: true } });
    expect(second).toMatchObject({ status: 'rejected' });
  });

  it('deletes nothing: an old merged S-* branch and worktree stay', async () => {
    const { h, f, fm, sequence } = quiet();
    const sm = await spawnBranchedSm(h, fm.id, 'Calc');
    const question = await h.service.factorySequenceRemovalQuestion(f.id, sequence.id);
    await expect(h.service.factoryRemoveSequenceConfirmed(f.id, sequence.id, told(question))).resolves.toMatchObject({ removed: true, closedSessionIds: [sm.sessionId] });
    expect(await branchExists(h.workDir, 'S-calc')).toBe(true);
    expect(existsSync(sm.worktree.path)).toBe(true);
  });

  it('a session that cannot be closed is reported, and the sequence still leaves', async () => {
    const { h, sm, sequenceId, ask, remove, listed } = await busy();
    const question = await ask();
    const removeSession = h.sessionManager.removeSession;
    h.sessionManager.removeSession = (id, options) => { if (id === sm.sessionId) throw new Error('held'); removeSession(id, options); };
    const result = await remove(question);
    expect(result).toMatchObject({ removed: true, leftBehind: [expect.stringContaining('held')] });
    expect(listed()).not.toContain(sequenceId);
  });
});
