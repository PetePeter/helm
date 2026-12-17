/** The trunk model over real git: workers are cut from the target branch and their sequence manager lands them back on it. */
import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { branchExists, deleteMergedBranch, isLanded, landSquashed } from '../../src/session/factory-git.js';
import { commit, sh, trunkTeam } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 });

type Team = Awaited<ReturnType<typeof trunkTeam>>;

async function secondWorker(t: Team, title = 'Second') {
  const plan = t.h.planManager.create(t.h.workDir, title, 'x');
  return t.h.service.factorySpawn(t.sm.sessionId, { roleId: 'worker', planId: plan.humanId!, cliTypeId: 'claude-code' });
}

describe('a sequence manager lands its workers on the target branch', () => {
  it('lands and pushes the worker, and the next worker starts from the result', async () => {
    const t = await trunkTeam({ pushToRemote: true });
    const remote = join(t.h.workDir, '..', 'remote.git');
    mkdirSync(remote);
    sh(remote, 'init', '-q', '--bare', '-b', 'main');
    sh(t.h.workDir, 'remote', 'add', 'origin', remote);
    sh(t.h.workDir, 'push', '-q', '-u', 'origin', 'main');
    expect(t.worker.worktree!.baseBranch).toBe('main');

    const result = await t.merge(t.sm.sessionId, t.worker.sessionId);
    expect(result).toMatchObject({ ok: true, merged: true });
    expect(result.steps.every(step => step.ok)).toBe(true);
    expect(existsSync(join(t.h.workDir, 'cart.txt'))).toBe(true);
    expect(sh(remote, 'rev-parse', 'main')).toBe(sh(t.h.workDir, 'rev-parse', 'main'));
    expect(t.h.factories.list()[0].merges!.at(-1)).toMatchObject({ state: 'merged', into: 'main', push: 'ok' });

    const next = await secondWorker(t);
    expect(existsSync(join(next.worktree!.path, 'cart.txt'))).toBe(true);
  });

  it('says there is nothing to merge for a sequence manager, and what to do instead', async () => {
    const t = await trunkTeam();
    const refusal = await t.merge(t.fm.id, t.sm.sessionId).catch((e: Error) => e.message);
    expect(refusal).toMatch(/nothing to merge.*factory_remove_sequence.*session_close/s);
    expect(t.h.sessions.has(t.sm.sessionId)).toBe(true);
  });

  it('keeps a sequence manager open while a worker only it can land has a worktree, then lets it close', async () => {
    const t = await trunkTeam();
    await expect(t.h.service.closeSession(t.sm.sessionId, { force: true })).rejects.toThrow(/still runs .*factory_merge first/);
    await t.merge(t.sm.sessionId, t.worker.sessionId);
    await expect(t.h.service.closeSession(t.sm.sessionId, { force: true })).resolves.toMatchObject({ ok: true });
  });

  it('shows the target branch and the sequence in factory_status', async () => {
    const t = await trunkTeam();
    const sequence = t.h.planManager.getSequencesForDirectory(t.h.workDir)[0];
    const fmNode = t.h.service.factoryStatus().factories[0].members[0];
    expect(fmNode.children[0]).toMatchObject({ sessionId: t.sm.sessionId, branch: 'main', sequenceId: sequence.id });
  });
});

describe('landing on the target branch is one commit of an up-to-date branch', () => {
  const tip = (dir: string, ref = 'HEAD') => sh(dir, 'rev-parse', ref);
  const trailer = (t: Team) => `Helm-Landed: ${t.worker.worktree!.branch} `;

  it('lands many commits as one, titled from the plan, with the branch and its tip on record', async () => {
    const t = await trunkTeam();
    commit(t.worker.worktree!.path, 'more.txt', 'x\n');
    const before = tip(t.h.workDir);
    const landedTip = tip(t.worker.worktree!.path);
    await t.merge(t.sm.sessionId, t.worker.sessionId);
    expect(tip(t.h.workDir, 'HEAD^')).toBe(before);
    expect(sh(t.h.workDir, 'log', '-1', '--format=%P').split(' ')).toHaveLength(1);
    expect(sh(t.h.workDir, 'log', '-1', '--format=%s')).toBe(`${t.plan.humanId} Add cart`);
    expect(sh(t.h.workDir, 'log', '-1', '--format=%b')).toContain(trailer(t) + landedTip);
    expect(sh(t.h.workDir, 'status', '--porcelain')).toBe('');
  });

  it('refuses a branch that is behind, naming the sync, and changes nothing', async () => {
    const t = await trunkTeam();
    commit(t.h.workDir, 'other.txt', 'x\n');
    const before = tip(t.h.workDir);
    await expect(t.merge(t.sm.sessionId, t.worker.sessionId)).rejects.toThrow(/is behind main.*factory_sync/s);
    expect(tip(t.h.workDir)).toBe(before);
    expect(t.h.sessions.get(t.worker.sessionId)?.frozen).toBeFalsy(); // it can take the message to sync
    await t.h.service.factorySync(t.worker.sessionId);
    await expect(t.merge(t.sm.sessionId, t.worker.sessionId)).resolves.toMatchObject({ ok: true });
  });

  it('takes two workers on the same file: the second meets the conflict in its own branch', async () => {
    const t = await trunkTeam();
    const other = await secondWorker(t);
    const dir = other.worktree!.path;
    commit(dir, 'cart.txt', 'second cart\n');
    const [one, two] = await Promise.allSettled([t.merge(t.sm.sessionId, t.worker.sessionId), t.merge(t.sm.sessionId, other.sessionId)]);
    expect(one.status).toBe('fulfilled');
    expect(String((two as PromiseRejectedResult).reason)).toMatch(/is behind main/);
    await expect(t.h.service.factorySync(other.sessionId)).resolves.toMatchObject({ conflicts: ['cart.txt'] });
    writeFileSync(join(dir, 'cart.txt'), 'cart\nsecond cart\n');
    await t.h.service.factoryCommit(other.sessionId, 'resolve');
    await expect(t.merge(t.sm.sessionId, other.sessionId)).resolves.toMatchObject({ ok: true });
    expect(readFileSync(join(t.h.workDir, 'cart.txt'), 'utf8')).toBe('cart\nsecond cart\n');
    expect(sh(t.h.workDir, 'rev-list', '--count', 'HEAD')).toBe('3'); // init and one per worker
  });

  it('finishes a landing whose clean-up stopped, without landing it twice', async () => {
    const t = await trunkTeam();
    const remove = vi.spyOn(t.h.projectStore, 'removeDirectory').mockImplementationOnce(() => { throw new Error('disk full'); });
    const close = vi.spyOn((t.h.service as any).sessionService, 'hardCloseSession').mockImplementationOnce(() => { throw new Error('busy'); });
    const branchDelete = t.worker.worktree!.branch;
    sh(t.h.workDir, 'branch', 'keep', branchDelete);
    const first = await t.merge(t.sm.sessionId, t.worker.sessionId);
    expect(first.merged).toBe(true);
    expect(first.steps.some(step => !step.ok)).toBe(true);
    remove.mockRestore(); close.mockRestore();
    const landed = tip(t.h.workDir);
    const second = await t.h.service.factoryCleanup(undefined, t.worker.sessionId);
    expect(second.ok).toBe(true);
    expect(tip(t.h.workDir)).toBe(landed);
    expect(await branchExists(t.h.workDir, branchDelete)).toBe(false);
  });

  it('counts a branch as landed only at the tip that landed: a commit made after it keeps the branch', async () => {
    const t = await trunkTeam();
    const { path, branch } = t.worker.worktree!;
    const repoDir = t.h.workDir;
    await landSquashed({ repoDir, targetBranch: 'main', branch, title: 'P-1 x', body: 'b' });
    expect(await isLanded(repoDir, branch, 'main')).toBe(true);
    expect((await t.merge(t.sm.sessionId, t.worker.sessionId).catch((e: Error) => e)) instanceof Error).toBe(false);

    const other = await secondWorker(t);
    commit(other.worktree!.path, 'b.txt', 'b\n');
    await landSquashed({ repoDir, targetBranch: 'main', branch: other.worktree!.branch, title: 'P-2 y', body: 'b' });
    commit(other.worktree!.path, 'late.txt', 'late\n');
    expect(await isLanded(repoDir, other.worktree!.branch, 'main')).toBe(false);
    await expect(deleteMergedBranch(repoDir, other.worktree!.branch, 'main')).rejects.toThrow(/is not merged/);
    await expect(t.h.service.factoryCleanup(undefined, other.sessionId)).rejects.toThrow(/not merged into/);
    expect(existsSync(path)).toBe(false);
  });

  it('reports a branch whose files already match the target, commits nothing and keeps the branch', async () => {
    const t = await trunkTeam();
    const dir = t.worker.worktree!.path;
    sh(dir, 'rm', '-q', 'cart.txt'); sh(dir, 'commit', '-q', '-m', 'undo');
    const before = tip(t.h.workDir);
    await expect(t.merge(t.sm.sessionId, t.worker.sessionId)).rejects.toThrow(/nothing to land/);
    expect(tip(t.h.workDir)).toBe(before);
    expect(await branchExists(t.h.workDir, t.worker.worktree!.branch)).toBe(true);
    expect(t.h.sessions.has(t.worker.sessionId)).toBe(true);
  });

  it('leaves the main checkout as it was when the landing cannot update it', async () => {
    const t = await trunkTeam();
    writeFileSync(join(t.h.workDir, 'cart.txt'), 'the user\'s own untracked file'); // in the way of the new file
    const before = tip(t.h.workDir);
    await expect(t.merge(t.sm.sessionId, t.worker.sessionId)).rejects.toThrow(/untracked/);
    expect(tip(t.h.workDir)).toBe(before);
    expect(sh(t.h.workDir, 'status', '--porcelain')).toBe('?? cart.txt');
    expect(readFileSync(join(t.h.workDir, 'cart.txt'), 'utf8')).toContain('own untracked');
    expect(t.h.sessions.has(t.worker.sessionId)).toBe(true);
  });

  it('still asks the user when the main checkout is on another branch or dirty', async () => {
    const t = await trunkTeam();
    writeFileSync(join(t.h.workDir, 'a.txt'), 'dirty\n');
    await expect(t.merge(t.sm.sessionId, t.worker.sessionId)).rejects.toThrow(/factory_ask/);
    sh(t.h.workDir, 'checkout', '--', 'a.txt');
    sh(t.h.workDir, 'checkout', '-q', '-b', 'side');
    await expect(t.merge(t.sm.sessionId, t.worker.sessionId)).rejects.toThrow(/is on "side"/);
  });

  it('passes the close check, and the sequence can go, after a squash landing left its branch behind', async () => {
    const t = await trunkTeam();
    const sequence = t.h.planManager.getSequencesForDirectory(t.h.workDir)[0];
    t.h.planManager.assignSequence(t.plan.id, sequence.id);
    const { branch } = t.worker.worktree!;
    const landedTip = tip(t.h.workDir, branch);
    await t.merge(t.sm.sessionId, t.worker.sessionId);
    sh(t.h.workDir, 'branch', branch, landedTip); // as if its deletion had failed
    expect(await t.h.service.factoryCloseCheck(t.factory.id, sequence.id)).toMatchObject({ ok: true });
    await expect(t.h.service.factoryRemoveSequence(t.fm.id, t.factory.id, sequence.id)).resolves.toMatchObject({ closedSessionIds: [t.sm.sessionId] });
  });
});
