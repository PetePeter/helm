/**
 * Leftover plan branches (P-3182): a merge whose worktree directory was locked kept the branch for
 * good. What may be deleted, when it is retried, and that a restart forgets nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Sees each of Helm's git calls right before it runs: the moment a worker's late commit could slip in. */
const race = vi.hoisted(() => ({ beforeGit: null as ((args: string[]) => void) | null }));
vi.mock('node:child_process', async original => {
  const real = await original<typeof import('node:child_process')>();
  return {
    ...real,
    execFile: (file: string, args: string[], ...rest: unknown[]) => {
      race.beforeGit?.(args);
      return (real.execFile as (...all: unknown[]) => unknown)(file, args, ...rest);
    },
  };
});

import { branchExists, createWorktree, landSquashed, removeWorktree, sweepLandedBranches, worktreePathFor } from '../../src/session/factory-git.js';
import { makeFactoryHarness, sh, trunkTeam } from './factory-harness.js';
import { holdDir } from './hold-dir.js';

vi.setConfig({ testTimeout: 60_000 });

const TWO_HOURS = 2 * 60 * 60_000;

afterEach(() => { race.beforeGit = null; });

/** A branch exactly as factory_spawn cuts it; its worktree goes again unless kept. */
async function cut(repo: string, branch: string, options: { keepWorktree?: boolean } = {}): Promise<string> {
  const path = worktreePathFor(repo, branch);
  await createWorktree({ repoDir: repo, baseBranch: 'main', branch, path });
  if (!options.keepWorktree) await removeWorktree(repo, path);
  return sh(repo, 'rev-parse', branch);
}

/** The same branch without the cost of a worktree: git writes this reflog entry for it. */
const ref = (repo: string, branch: string, at: string, from = 'refs/heads/main') =>
  sh(repo, 'update-ref', '--create-reflog', '-m', `branch: Created from ${from}`, `refs/heads/${branch}`, at);

/** A commit on top of main that no branch has yet, changing nothing unless given another tree. */
const loose = (repo: string, message: string, tree = 'main^{tree}') => sh(repo, 'commit-tree', tree, '-p', 'main', '-m', message);

describe('which leftover branches may go', () => {
  it('deletes only branches Helm made, that landed, and that nothing uses; the rest stay with a reason', async () => {
    const { workDir: repo } = makeFactoryHarness({ git: true });
    const blob = sh(repo, 'hash-object', '-w', 'a.txt');
    const tree = execFileSync('git', ['mktree'], { cwd: repo, input: `100644 blob ${blob}\tone.txt\n`, encoding: 'utf8' }).trim();
    const work = loose(repo, 'work', tree);
    sh(repo, 'branch', 'P-1-squashed', work); // no creation entry of Helm's: the landing alone is proof enough
    await landSquashed({ repoDir: repo, targetBranch: 'main', branch: 'P-1-squashed', title: 'one', body: 'x' });
    sh(repo, 'commit', '-q', '--allow-empty', '-m', `four\n\nHelm-Landed: P-4-late ${work}`);
    const main = sh(repo, 'rev-parse', 'main');
    await cut(repo, 'P-2-no-work');
    mkdirSync(worktreePathFor(repo, 'P-2-no-work'), { recursive: true }); // the empty directory a lock left

    ref(repo, 'P-3-unlanded', loose(repo, 'three'));
    ref(repo, 'P-4-late', sh(repo, 'commit-tree', `${work}^{tree}`, '-p', work, '-m', 'after the landing'));
    await cut(repo, 'P-5-fresh', { keepWorktree: true });
    ref(repo, 'P-6-files', main);
    mkdirSync(worktreePathFor(repo, 'P-6-files'));
    writeFileSync(join(worktreePathFor(repo, 'P-6-files'), 'evidence.txt'), 'x');
    ref(repo, 'P-7-session', main);
    ref(repo, 'P-7-session-h2', main, 'refs/heads/P-7-session'); // a second worker on a plan, cut from the lead's branch: without work it looks landed
    sh(repo, 'branch', 'P-8-by-hand', 'main');
    ref(repo, 'P-9-target', main);
    sh(repo, 'branch', 'my-own', 'main');

    const result = await sweepLandedBranches(repo, { targets: ['main', 'P-9-target'], inUse: branch => branch === 'P-7-session' });

    expect(result.deleted).toEqual([{ branch: 'P-1-squashed', tip: work }, { branch: 'P-2-no-work', tip: main }]);
    const reasons = Object.fromEntries(result.kept.map(k => [k.branch, k.reason]));
    expect(reasons).toEqual({
      'P-3-unlanded': expect.stringMatching(/work that is not on main/),
      'P-4-late': expect.stringMatching(/work that is not on main/),
      'P-5-fresh': expect.stringMatching(/checked out at/),
      'P-6-files': expect.stringMatching(/still has files/),
      'P-7-session': expect.stringMatching(/session/),
      'P-7-session-h2': expect.stringMatching(/no proof that Helm made it/),
      'P-8-by-hand': expect.stringMatching(/no proof that Helm made it/),
      'P-9-target': expect.stringMatching(/a factory lands on it/),
    });
    expect(sh(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').sort())
      .toEqual(['main', 'my-own', ...Object.keys(reasons)].sort());
  });

  it('keeps a branch that gains a commit between the check and the delete', async () => {
    const { workDir: repo } = makeFactoryHarness({ git: true });
    ref(repo, 'P-1-racing', 'main');
    const late = loose(repo, 'late');
    race.beforeGit = args => { if (args.includes('update-ref')) sh(repo, 'update-ref', 'refs/heads/P-1-racing', late); };
    const result = await sweepLandedBranches(repo, { targets: ['main'], inUse: () => false });
    expect(result.deleted).toEqual([]);
    expect(result.kept).toEqual([{ branch: 'P-1-racing', reason: expect.any(String), failed: true }]);
    expect(sh(repo, 'rev-parse', 'P-1-racing')).toBe(late);
  });

  it('keeps a branch that gains a commit while it lands: only what landed counts as landed', async () => {
    const { workDir: repo } = makeFactoryHarness({ git: true });
    const blob = sh(repo, 'hash-object', '-w', 'a.txt');
    const tree = execFileSync('git', ['mktree'], { cwd: repo, input: `100644 blob ${blob}\tone.txt\n`, encoding: 'utf8' }).trim();
    const landed = loose(repo, 'work', tree);
    ref(repo, 'P-1-racing', landed);
    const late = sh(repo, 'commit-tree', tree, '-p', landed, '-m', 'late');
    race.beforeGit = args => { if (args.some(arg => arg === 'refs/heads/main^{tree}')) sh(repo, 'update-ref', 'refs/heads/P-1-racing', late); };
    await landSquashed({ repoDir: repo, targetBranch: 'main', branch: 'P-1-racing', title: 'one', body: 'x' });
    expect(sh(repo, 'rev-parse', 'P-1-racing')).toBe(late);
    expect(sh(repo, 'log', '-1', '--format=%B', 'main')).toContain(`Helm-Landed: P-1-racing ${landed}`);
    const result = await sweepLandedBranches(repo, { targets: ['main'], inUse: () => false });
    expect(result).toEqual({ deleted: [], kept: [{ branch: 'P-1-racing', reason: expect.stringMatching(/not on main/) }] });
  });
});

describe('when leftovers are swept', () => {
  it('at Helm start, from git alone, in every repository: a broken one does not stop the next', async () => {
    const h = makeFactoryHarness({ git: true });
    const broken = join(h.workDir, '..', 'broken');
    mkdirSync(join(broken, '.git'), { recursive: true });
    h.factories.create({ projectId: h.projectStore.resolveForPath(broken).id, name: 'Broken', targetBranch: 'main', pushToRemote: false });
    h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main', pushToRemote: false });
    ref(h.workDir, 'P-1-left', 'main');
    mkdirSync(worktreePathFor(h.workDir, 'P-1-left'), { recursive: true });
    ref(h.workDir, 'P-2-dormant', 'main');
    h.sessions.set('dormant', { id: 'dormant', name: 'W', factoryBranch: 'P-2-dormant' });

    h.service.startFactorySweep();
    await h.service.factorySwept();

    expect(await branchExists(h.workDir, 'P-1-left')).toBe(false);
    expect(existsSync(worktreePathFor(h.workDir, 'P-1-left'))).toBe(false);
    expect(await branchExists(h.workDir, 'P-2-dormant')).toBe(true);
  });

  it('factory_reconcile reports the branches it deleted and those it kept', async () => {
    const h = makeFactoryHarness({ git: true });
    const factory = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main', pushToRemote: false });
    ref(h.workDir, 'P-1-left', 'main');
    ref(h.workDir, 'P-2-unlanded', loose(h.workDir, 'two'));
    const tip = sh(h.workDir, 'rev-parse', 'main');
    const report = await h.service.factoryReconcile(undefined, factory.id);
    expect(report.branches).toEqual({
      deleted: [{ branch: 'P-1-left', tip }],
      kept: [{ branch: 'P-2-unlanded', reason: expect.stringMatching(/not on main/) }],
    });
  });

  describe.skipIf(process.platform !== 'win32')('after a merge whose directory is held', () => {
    const realInterval = setInterval;
    let pump: ReturnType<typeof setInterval> | undefined;
    beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
    afterEach(() => { clearInterval(pump); vi.useRealTimers(); });

    it('deletes the branch at once, and the directory at a 2-hour retry once it is free', async () => {
      const { h, sm, worker, merge } = await trunkTeam();
      const { path, branch } = worker.worktree!;
      const holder = holdDir(path);
      try {
        pump = realInterval(() => vi.advanceTimersByTime(250), 5); // the merge's own waits for the lock
        const result = await merge(sm.sessionId, worker.sessionId);
        clearInterval(pump);
        expect(result.steps.find(s => s.step === 'delete branch')).toMatchObject({ ok: true });
        expect(await branchExists(h.workDir, branch)).toBe(false);
        expect(existsSync(path)).toBe(true);

        const pass = async (ms: number) => { vi.advanceTimersByTime(ms); await h.service.factorySwept(); };
        await h.service.factorySwept();
        for (const short of [1_000, 2_000, 4_000, 8_000]) await pass(short);
        await pass(TWO_HOURS); // still held
        expect(existsSync(path)).toBe(true);
        await holder.release();
        await pass(TWO_HOURS - 1_000);
        expect(existsSync(path)).toBe(true); // nothing polls in between
        await pass(1_000);
        expect(existsSync(path)).toBe(false);
        mkdirSync(path);
        await pass(TWO_HOURS);
        expect(existsSync(path)).toBe(true); // nothing was left, so no further pass ran
      } finally {
        await holder.release();
      }
    });
  });
});
