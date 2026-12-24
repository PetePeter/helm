/** Huddles, the way back: helpers merge into the lead, the lead lands once. Against real temp git repositories. */
import { describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join as joinPath } from 'node:path';
import { branchExists } from '../../src/session/factory-git.js';
import { MemoryManager } from '../../src/session/memory-manager.js';
import { NotePool } from '../../src/session/plan-notes/note-pool.js';
import { planHuddle } from '../../src/session/plan-huddle.js';
import { commit, huddleTeam, sh } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Real git repositories: slow under a loaded full-suite run.
vi.setConfig({ testTimeout: 180_000 });

describe('merging a huddle: helpers into the lead, the lead onto the target', () => {
  const read = (dir: string, file: string) => readFileSync(joinPath(dir, file), 'utf8');

  it('brings two helpers together in the lead\'s branch, and lands and completes the plan once', async () => {
    const t = await huddleTeam();
    const { h, factory, plan, sm, worker, merge, join } = t;
    const sequence = h.planManager.getSequencesForDirectory(h.workDir)[0];
    h.planManager.assignSequence(plan.id, sequence.id);
    const landed = () => h.factories.get(factory.id)?.uatRounds?.[sequence.id]?.landed ?? 0;
    const [second, third] = [await join(), await join()];
    const lead = worker.worktree!;
    const trunk = sh(h.workDir, 'rev-parse', 'main');
    commit(second.worktree!.path, 'two.txt', 'two\n');
    commit(third.worktree!.path, 'three.txt', 'three\n');

    expect((await merge(sm.sessionId, second.sessionId)).steps.filter(step => !step.ok)).toEqual([]);
    // The lead's branch moved on, so the third has to take that in first: a conflict could only be there.
    await expect(merge(sm.sessionId, third.sessionId)).rejects.toThrow(/behind.*factory_sync/);
    await h.service.factorySync(third.sessionId);
    await merge(sm.sessionId, third.sessionId);

    expect(read(lead.path, 'two.txt') + read(lead.path, 'three.txt')).toBe('two\nthree\n');
    for (const helper of [second, third]) {
      expect(h.sessions.has(helper.sessionId)).toBe(false);
      expect(existsSync(helper.worktree!.path)).toBe(false);
      expect(await branchExists(h.workDir, helper.worktree!.branch)).toBe(false);
    }
    expect(sh(h.workDir, 'rev-parse', 'main')).toBe(trunk);
    expect(h.planManager.getItem(plan.id)?.status).toBe('coding');
    expect(landed()).toBe(0);
    // The factory board reads a planId here as "this plan has merged".
    expect(h.factories.get(factory.id)!.merges!.map(m => [m.into, m.planId])).toEqual([[lead.branch, undefined], [lead.branch, undefined]]);
    expect(h.sessions.get(worker.sessionId)!.frozen).toBeFalsy();

    await merge(sm.sessionId, worker.sessionId);
    expect(sh(h.workDir, 'rev-list', '--count', `${trunk}..main`)).toBe('1');
    expect(['cart.txt', 'two.txt', 'three.txt'].every(file => existsSync(joinPath(h.workDir, file)))).toBe(true);
    expect(h.planManager.getItem(plan.id)?.status).toBe('done');
    expect(landed()).toBe(1);
  });

  it('meets a conflict in the helper\'s branch, and leaves the lead\'s as it was', async () => {
    const { h, sm, worker, merge, join } = await huddleTeam();
    const helper = await join();
    const [leadDir, dir] = [worker.worktree!.path, helper.worktree!.path];
    commit(leadDir, 'a.txt', 'lead\n');
    commit(dir, 'a.txt', 'helper\n');
    const tip = sh(leadDir, 'rev-parse', 'HEAD');

    await expect(merge(sm.sessionId, helper.sessionId)).rejects.toThrow(/factory_sync/);
    expect(await h.service.factorySync(helper.sessionId)).toMatchObject({ ok: false, conflicts: ['a.txt'] });
    expect([sh(leadDir, 'rev-parse', 'HEAD'), sh(leadDir, 'status', '--porcelain'), read(leadDir, 'a.txt')]).toEqual([tip, '', 'lead\n']);

    writeFileSync(joinPath(dir, 'a.txt'), 'both\n');
    await h.service.factoryCommit(helper.sessionId, 'resolve');
    await merge(sm.sessionId, helper.sessionId);
    expect(read(leadDir, 'a.txt')).toBe('both\n');
  });

  it('changes nothing while the lead is working, has uncommitted work or is being reviewed, or the helper has new files', async () => {
    const { h, sm, worker, merge, join } = await huddleTeam();
    h.service.setFactoryMergeIdleWait(10);
    const leadDir = worker.worktree!.path;
    const reviewer = await h.service.factorySpawn(sm.sessionId, { roleId: 'reviewer', cliTypeId: 'claude-code', reviewOf: worker.sessionId });
    const helper = await join();
    commit(helper.worktree!.path, 'cart.txt', 'helper cart\n');
    const tip = sh(leadDir, 'rev-parse', 'HEAD');
    const refused = async (why: RegExp) => {
      await expect(merge(sm.sessionId, helper.sessionId)).rejects.toThrow(why);
      expect(sh(leadDir, 'rev-parse', 'HEAD')).toBe(tip);
      for (const id of [worker.sessionId, helper.sessionId]) expect(h.sessions.get(id)!.frozen).toBeFalsy();
    };

    await refused(/is testing/);
    h.sessionManager.removeSession(reviewer.sessionId);
    h.sessionManager.updateSession(worker.sessionId, { state: 'implementing', activityLevel: 'active' });
    await refused(/still working/);
    h.sessionManager.updateSession(worker.sessionId, { state: 'idle', activityLevel: 'idle' });
    writeFileSync(joinPath(leadDir, 'cart.txt'), 'half done\n');
    await refused(/uncommitted changes/);
    expect(read(leadDir, 'cart.txt')).toBe('half done\n');
    sh(leadDir, 'checkout', '--', 'cart.txt');
    writeFileSync(joinPath(helper.worktree!.path, 'repro.txt'), 'x');
    await refused(/repro\.txt/);
  });

  it('still merges into the branch of a lead whose session is gone', async () => {
    const { h, sm, worker, merge, join } = await huddleTeam();
    const helper = await join();
    commit(helper.worktree!.path, 'two.txt', 'two\n');
    h.sessionManager.removeSession(worker.sessionId, { force: true });
    await merge(sm.sessionId, helper.sessionId);
    expect(read(worker.worktree!.path, 'two.txt')).toBe('two\n');
  });

  it('proves a merged helper branch that stayed behind landed with the lead, but not a commit made later', async () => {
    const { h, factory, plan, sm, worker, merge, join } = await huddleTeam();
    // The close check only looks at plans of the factory's own sequences.
    h.planManager.assignSequence(plan.id, h.planManager.getSequencesForDirectory(h.workDir)[0].id);
    const helper = await join();
    const { branch } = helper.worktree!;
    commit(helper.worktree!.path, 'two.txt', 'two\n');
    const tip = sh(helper.worktree!.path, 'rev-parse', 'HEAD');
    await merge(sm.sessionId, helper.sessionId);
    sh(h.workDir, 'branch', branch, tip); // what a locked worktree folder leaves
    await merge(sm.sessionId, worker.sessionId);
    const unmerged = async () => (await h.service.factoryCloseCheck(factory.id)).checks.filter(check => !check.ok).map(check => check.detail).join();
    expect(await branchExists(h.workDir, branch)).toBe(false);

    const later = sh(h.workDir, 'commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'later');
    sh(h.workDir, 'branch', branch, later);
    await h.service.factoryReconcile(undefined, factory.id);
    expect(await unmerged()).toContain(branch);
  });

  it('is reviewed once: on the lead\'s branch, when the helpers are in', async () => {
    const { h, sm, worker, merge, join } = await huddleTeam();
    const helper = await join();
    const review = (reviewOf: string) => h.service.factorySpawn(sm.sessionId, { roleId: 'reviewer', cliTypeId: 'claude-code', reviewOf });
    commit(helper.worktree!.path, 'two.txt', 'two\n');
    await expect(review(helper.sessionId)).rejects.toThrow(/lead's branch/);
    await expect(review(worker.sessionId)).rejects.toThrow(h.sessions.get(helper.sessionId)!.name);
    await merge(sm.sessionId, helper.sessionId);
    await expect(review(worker.sessionId)).resolves.toMatchObject({ roleId: 'reviewer' });
  });

  it('shows a helper\'s part in the notebook as taken by it, until the part is merged', async () => {
    const { h, plan, sm, worker, spawn, merge } = await huddleTeam();
    const members = () => planHuddle(h.planManager.getItem(plan.id)!, id => h.sessions.get(id) as never).members.map(s => s.id);
    const memory = new MemoryManager({
      resolveSessionProject: () => h.project.id, resolveSessionPlan: id => h.planManager.claimedPlanFor(id)?.id ?? null, membersOfPlan: members,
    });
    const pool = new NotePool(memory, members, id => h.sessions.get(id)?.name);
    h.service.setMemoryManager(memory, {} as never, undefined, pool);

    await expect(spawn({ part: 'the parser' })).rejects.toThrow(/joinHuddle/);
    const ask = (tldr: string) => memory.createForSession(worker.sessionId, { kind: 'question', tldr, content: tldr }).id;
    const [asked, other] = [ask('Who writes the parser?'), ask('Is the cache stale?')];
    const before = h.sessions.size;
    await expect(spawn({ joinHuddle: true, part: 'the parser', partNoteId: 'nope' })).rejects.toThrow(/not an open question/);
    expect(h.sessions.size).toBe(before);
    const helper = await spawn({ joinHuddle: true, part: 'the parser, src/parse.ts', partNoteId: asked });
    // The part replaces the question it answers; the other one stays open. Settled here, for the rest of the test.
    expect(pool.poolOf(plan.id).map(note => note.id)).not.toContain(asked);
    expect(pool.poolOf(plan.id).map(note => note.id)).toContain(other);
    await expect(spawn({ joinHuddle: true, part: 'the parser again', partNoteId: asked })).rejects.toThrow(/not an open question/);
    memory.setDormant(other, true);
    expect(pool.poolOf(plan.id)).toMatchObject([{ kind: 'question', tldr: 'Part: the parser, src/parse.ts', taken: { sessionId: helper.sessionId } }]);
    await vi.waitFor(() => expect(h.delivered.find(d => d.sessionId === helper.sessionId)?.text).toContain('Your part is: the parser, src/parse.ts'));

    commit(helper.worktree!.path, 'two.txt', 'two\n');
    await merge(sm.sessionId, helper.sessionId);
    pool.returnAbandoned();
    // Done, so nobody may pick it up again.
    expect(pool.poolOf(plan.id)).toEqual([]);
  });
});
