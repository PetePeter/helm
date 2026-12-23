/**
 * What goes wrong around a merge, over real git: a child that moved off its branch, a merge that
 * stopped halfway, two callers at once, a question that outlives its asker, and what a retry or
 * factory_cleanup can still finish. Everything here is real git in a temp dir; sessions are rows.
 */
import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { branchExists, pruneWorktrees, quarantineRoot, worktreePathFor, worktreeRegistered } from '../../src/session/factory-git.js';
import { recordRemovedSession } from '../../src/session/recycle-bin-manager.js';
import { serializeSession } from '../../src/session/session-persistence.js';
import { commit, makeFactoryHarness, sh, team, spawnSm } from './factory-harness.js';
import { holdDir } from './hold-dir.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 });

describe('factory_merge merges the branch Helm recorded', () => {
  it('refuses a child whose worktree has moved to another branch, and deletes nothing', async () => {
    const { h, sm, worker, merge } = await team();
    sh(worker.worktree!.path, 'checkout', '-q', '-b', 'rogue');
    commit(worker.worktree!.path, 'rogue.txt', 'x\n');

    await expect(merge(sm.sessionId, worker.sessionId)).rejects.toThrow(/not its recorded branch "P-\d+-/);
    expect(await branchExists(h.workDir, worker.worktree!.branch)).toBe(true);
    expect(await branchExists(h.workDir, 'rogue')).toBe(true);
    expect(existsSync(worker.worktree!.path)).toBe(true);
    expect(h.sessions.has(worker.sessionId)).toBe(true);
    expect(h.sessions.get(worker.sessionId)?.frozen).toBeFalsy();
  });

  it('refuses a detached HEAD', async () => {
    const { h, sm, worker, merge } = await team();
    sh(worker.worktree!.path, 'checkout', '-q', '--detach');
    await expect(merge(sm.sessionId, worker.sessionId)).rejects.toThrow(/detached HEAD/);
    expect(await branchExists(h.workDir, worker.worktree!.branch)).toBe(true);
  });

  it('refuses a session that has no recorded branch rather than guessing from its checkout', async () => {
    const { h, sm, worker, merge } = await team();
    const { factoryBranch: _gone, ...rest } = h.sessions.get(worker.sessionId)!;
    h.sessions.set(worker.sessionId, rest);
    await expect(merge(sm.sessionId, worker.sessionId)).rejects.toThrow(/no recorded branch/);
  });

  it('requires the child to be idle, and does not freeze one that is still working', async () => {
    const { h, sm, worker, merge } = await team();
    h.service.setFactoryMergeIdleWait(25);
    h.sessionManager.updateSession(worker.sessionId, { activityLevel: 'active' });
    expect(h.sessions.get(worker.sessionId)?.activityLevel).toBe('active');
    await expect(merge(sm.sessionId, worker.sessionId)).rejects.toThrow(/still working/);
    expect(h.sessions.get(worker.sessionId)?.frozen).toBeFalsy();
  });

  it('freezes the child while it merges and thaws it when the merge stops (conflict or dirty tree)', async () => {
    const { h, sm, worker, merge } = await team();
    const frozen: boolean[] = [];
    const original = h.sessionManager.setSessionFrozen;
    h.sessionManager.setSessionFrozen = (id: string, value: boolean) => { frozen.push(value); original(id, value); };

    commit(sm.worktree!.path, 'cart.txt', 'sequence manager version\n');
    await expect(merge(sm.sessionId, worker.sessionId)).resolves.toMatchObject({ ok: false, conflicts: ['cart.txt'] });
    expect(frozen).toEqual([true, false]);
    expect(h.sessions.get(worker.sessionId)?.frozen).toBe(false); // it can take the resolve-the-conflict message
  });

  it('does not thaw a child the user had frozen', async () => {
    const { h, sm, worker, merge } = await team();
    h.sessions.set(worker.sessionId, { ...h.sessions.get(worker.sessionId)!, frozen: true });
    commit(sm.worktree!.path, 'cart.txt', 'sequence manager version\n');
    await merge(sm.sessionId, worker.sessionId);
    expect(h.sessions.get(worker.sessionId)?.frozen).toBe(true);
  });

  it('finishes the cleanup of a merge that already landed instead of failing on it (a retry)', async () => {
    const { h, plan, sm, worker, merge } = await team();
    // The merge itself happened (an earlier call died before its cleanup): the branch is already in the parent's.
    sh(sm.worktree!.path, 'merge', '--no-ff', '-q', '-m', 'earlier merge', worker.worktree!.branch);

    const result = await merge(sm.sessionId, worker.sessionId);
    expect(result.ok).toBe(true);
    expect(result.steps[0]).toMatchObject({ step: 'merge', ok: true, detail: expect.stringContaining('already part of') });
    expect(result.steps.every(step => step.ok)).toBe(true);
    expect(existsSync(worker.worktree!.path)).toBe(false);
    expect(await branchExists(h.workDir, worker.worktree!.branch)).toBe(false);
    expect(h.planManager.getItem(plan.id)?.status).toBe('done');
  });
});

describe('a home is decided by role, not by where a session stands', () => {
  it('gives a sequence manager with no recorded branch the target branch, even one the user started', async () => {
    const h = makeFactoryHarness({ git: true });
    const factory = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main', pushToRemote: false });
    const sm = h.service.spawnCli('claude-code', h.workDir, 'SM', { roleId: 'sequence-manager', factoryId: factory.id });
    const plan = h.planManager.create(h.workDir, 'Thing', 'do it');

    const worker = await h.service.factorySpawn(sm.id, { roleId: 'worker', planId: plan.humanId!, cliTypeId: 'claude-code' });
    expect(worker.worktree?.baseBranch).toBe('main');
  });

  it('cuts a worker from the branch Helm recorded for its sequence manager, whatever that worktree has checked out', async () => {
    const { h, plan, sm, factory, fm } = await team();
    sh(sm.worktree!.path, 'checkout', '-q', '-b', 'detour');
    const second = h.planManager.create(h.workDir, 'Second thing', 'do it');
    const worker = await h.service.factorySpawn(sm.sessionId, { roleId: 'worker', planId: second.humanId!, cliTypeId: 'claude-code' });
    expect(worker.worktree!.baseBranch).toBe(sm.worktree!.branch);
    void plan; void factory; void fm;
  });

  it('keeps the factory manager on the target branch in the main checkout', async () => {
    const { sm } = await team();
    expect(sm.worktree!.baseBranch).toBe('main');
  });
});

describe('races', () => {
  it('lets only one of two concurrent spawns take the last worker slot', async () => {
    const { h, factory, sm } = await team();
    h.factories.update(factory.id, { maxWorkers: 2 }); // the team's worker already holds one
    const a = h.planManager.create(h.workDir, 'Race A', 'x');
    const b = h.planManager.create(h.workDir, 'Race B', 'x');
    const results = await Promise.allSettled([
      h.service.factorySpawn(sm.sessionId, { roleId: 'worker', planId: a.humanId!, cliTypeId: 'claude-code' }),
      h.service.factorySpawn(sm.sessionId, { roleId: 'worker', planId: b.humanId!, cliTypeId: 'claude-code' }),
    ]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find(r => r.status === 'rejected') as PromiseRejectedResult;
    expect(String(refused.reason)).toMatch(/already runs 2 of 2/);
    const workers = [...h.sessions.values()].filter(s => s.factoryRoleId === 'worker');
    expect(workers).toHaveLength(2);
  });

  it('serialises two merges into the same branch: both land, neither trips git\'s locks', async () => {
    const t = await team();
    const second = t.h.planManager.create(t.h.workDir, 'Second', 'x');
    const worker2 = await t.h.service.factorySpawn(t.sm.sessionId, { roleId: 'worker', planId: second.humanId!, cliTypeId: 'claude-code' });
    commit(worker2.worktree!.path, 'second.txt', 'two\n');

    const [one, two] = await Promise.all([t.merge(t.sm.sessionId, t.worker.sessionId), t.merge(t.sm.sessionId, worker2.sessionId)]);
    expect(one.ok && two.ok).toBe(true);
    expect(existsSync(join(t.sm.worktree!.path, 'cart.txt'))).toBe(true);
    expect(existsSync(join(t.sm.worktree!.path, 'second.txt'))).toBe(true);
  });
});

describe('a question does not outlive the session that asked it', () => {
  async function asked() {
    const t = await team();
    t.h.factories.setPending(t.factory.id, { sessionId: t.sm.sessionId, roleId: 'sequence-manager', question: 'which db?', at: 1 });
    return t;
  }

  it('is dropped when the asker is removed', async () => {
    const { h, factory, sm, fm } = await asked();
    h.sessionManager.removeSession(sm.sessionId, { force: true });
    expect(h.factories.get(factory.id)?.asks).toBeUndefined();
    expect(h.factories.get(factory.id)?.settledAsks).toBeUndefined();
    h.factories.setPending(factory.id, { sessionId: fm.id, roleId: 'factory-manager', question: 'next?', at: 2 });
    expect(h.factories.get(factory.id)?.asks).toHaveLength(1);
  });

  it('is left alone when a different session goes', async () => {
    const { h, factory, worker } = await asked();
    h.sessionManager.removeSession(worker.sessionId, { force: true });
    expect(h.factories.get(factory.id)?.asks).toHaveLength(1);
  });

  it('moves to the replacement when a CLI switch replaces the asker', async () => {
    const { h, factory, sm } = await asked();
    h.sessions.set('replacement', { id: 'replacement', name: 'SM2', cliType: 'codex', factoryId: factory.id, factoryRoleId: 'sequence-manager' });
    (h.service as any).sessionService.inheritFactoryPlace(h.sessions.get(sm.sessionId), 'replacement');
    expect(h.factories.get(factory.id)?.asks?.map(ask => ask.sessionId)).toEqual(['replacement']);
  });
});

describe('recovering from a spawn that failed halfway', () => {
  it('removes the worktree and branch when registering the directory fails, and leaves no session', async () => {
    const { h, fm } = await team();
    const sm2 = await spawnSm(h, fm.id, 'Other');
    const plan = h.planManager.create(h.workDir, 'Doomed', 'x');
    const sessionsBefore = h.sessions.size;
    vi.spyOn(h.projectStore, 'addDirectory').mockImplementationOnce(() => { throw new Error('disk full'); });

    await expect(h.service.factorySpawn(sm2.sessionId, { roleId: 'worker', planId: plan.humanId!, cliTypeId: 'claude-code' })).rejects.toThrow(/disk full/);
    expect(h.sessions.size).toBe(sessionsBefore);
    expect(existsSync(worktreePathFor(h.workDir, `${plan.humanId}-doomed`))).toBe(false);
    expect(await branchExists(h.workDir, `${plan.humanId}-doomed`)).toBe(false);
  });
});

describe('factory_cleanup', () => {
  /** A bin the test fills the way the real one is filled by recordRemovedSession when a session closes. */
  function withBin(h: ReturnType<typeof makeFactoryHarness>) {
    const entries: Array<Record<string, any>> = [];
    h.service.setRecycleBinService({ list: () => entries as never, peek: () => null }, 'p1', async () => null);
    return entries;
  }

  it('finishes what a stopped merge left behind, for the user, and again harmlessly', async () => {
    const t = await team();
    const entries = withBin(t.h);
    const row = { ...t.h.sessions.get(t.worker.sessionId)! };
    const picture = { name: row.name, workingDir: row.workingDir, factoryId: row.factoryId, factoryBranch: row.factoryBranch, createdBySessionId: row.createdBySessionId };
    sh(t.sm.worktree!.path, 'merge', '--no-ff', '-q', '-m', 'merged by hand', t.worker.worktree!.branch);

    const first = await t.h.service.factoryCleanup(undefined, t.worker.sessionId);
    expect(first.ok).toBe(true);
    expect(first.steps.map(s => [s.step, s.ok])).toEqual([['close session', true], ['remove worktree', true], ['delete branch', true], ['reconcile', true]]);
    expect(existsSync(t.worker.worktree!.path)).toBe(false);
    expect(await branchExists(t.h.workDir, t.worker.worktree!.branch)).toBe(false);

    // The session is gone; the bin remembers where it was, so a second call still has a handle and finds nothing left to do.
    entries.push({ id: 'bin-1', sessionId: t.worker.sessionId, closedAt: 5, ...picture });
    const second = await t.h.service.factoryCleanup(undefined, t.worker.sessionId);
    expect(second.ok).toBe(true);
    expect(second.steps.map(s => s.detail)).toEqual([
      'already closed', expect.stringContaining('already removed'), expect.stringContaining('already deleted'), 'disk and registry clean',
    ]);
  });

  it('quarantines a directory git no longer lists when Helm never checked it, though its branch has landed', async () => {
    const t = await team();
    sh(t.sm.worktree!.path, 'merge', '--no-ff', '-q', '-m', 'merged by hand', t.worker.worktree!.branch);
    const dir = t.worker.worktree!.path;
    const branch = t.worker.worktree!.branch;
    writeFileSync(join(dir, 'cart.txt'), 'edited, never committed');
    // Deregistered by something else than Helm's own removal.
    rmSync(join(t.h.workDir, '.git', 'worktrees', dir.split(/[\\/]/).pop()!), { recursive: true, force: true });
    await pruneWorktrees(t.h.workDir);
    expect(await worktreeRegistered(t.h.workDir, dir)).toBe(false);
    expect(existsSync(join(dir, 'cart.txt'))).toBe(true);

    const result = await t.h.service.factoryCleanup(undefined, t.worker.sessionId);
    expect(result.steps.map(s => [s.step, s.ok])).toEqual([['close session', true], ['remove worktree', true], ['delete branch', true], ['reconcile', true]]);
    expect(existsSync(dir)).toBe(false);
    expect(await branchExists(t.h.workDir, branch)).toBe(false);
    const [kept] = readdirSync(quarantineRoot(t.h.workDir));
    expect(readFileSync(join(quarantineRoot(t.h.workDir), kept, 'cart.txt'), 'utf8')).toBe('edited, never committed');
  });

  it.skipIf(process.platform !== 'win32')('finishes a removal it began after a clean check: git deregistered the directory, a lock stopped the delete', async () => {
    const t = await team();
    sh(t.sm.worktree!.path, 'merge', '--no-ff', '-q', '-m', 'merged by hand', t.worker.worktree!.branch);
    const { path: dir, branch } = t.worker.worktree!;
    const entries = withBin(t.h);
    entries.push({ ...t.h.sessions.get(t.worker.sessionId)!, id: 'bin-1', sessionId: t.worker.sessionId, closedAt: 5 });
    mkdirSync(join(dir, 'held'));
    const holder = holdDir(join(dir, 'held'));
    try {
      expect((await t.h.service.factoryCleanup(undefined, t.worker.sessionId)).ok).toBe(false);
      expect(await worktreeRegistered(t.h.workDir, dir)).toBe(false);
      expect(existsSync(join(dir, 'held'))).toBe(true);
      expect(await branchExists(t.h.workDir, branch)).toBe(true);
    } finally {
      await holder.release();
    }
    const retry = await t.h.service.factoryCleanup(undefined, t.worker.sessionId);
    expect(retry.ok).toBe(true);
    expect(retry.steps.find(s => s.step === 'remove worktree')?.detail).not.toContain('quarantine');
    expect(existsSync(dir)).toBe(false);
    expect(await branchExists(t.h.workDir, branch)).toBe(false);
  }, 120_000); // the real retries against the lock alone take 9 s

  it.skipIf(process.platform !== 'win32')('deletes the branch though a process holds the emptied worktree, names it, and finishes on retry', async () => {
    const t = await team();
    const entries = withBin(t.h);
    const row = { ...t.h.sessions.get(t.worker.sessionId)! };
    entries.push({ id: 'bin-1', sessionId: t.worker.sessionId, closedAt: 5, name: row.name, workingDir: row.workingDir, factoryId: row.factoryId, factoryBranch: row.factoryBranch, createdBySessionId: row.createdBySessionId });
    sh(t.sm.worktree!.path, 'merge', '--no-ff', '-q', '-m', 'merged by hand', t.worker.worktree!.branch);
    const dir = t.worker.worktree!.path;
    const branch = t.worker.worktree!.branch;
    // A dev server started in the worktree: it is its cwd and names it on its command line.
    const server = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', dir], { cwd: dir, stdio: 'ignore' });
    try {
      const held = await t.h.service.factoryCleanup(undefined, t.worker.sessionId);
      const remove = held.steps.find(s => s.step === 'remove worktree')!;
      expect(remove.ok).toBe(false);
      expect(remove.detail).toMatch(new RegExp(`held by .*\\(pid ${server.pid}\\)`));
      expect(held.steps.find(s => s.step === 'delete branch')).toMatchObject({ ok: true });
      expect(await branchExists(t.h.workDir, branch)).toBe(false);
      expect(existsSync(dir)).toBe(true);
    } finally {
      await new Promise(done => { server.once('exit', done); server.kill(); });
    }
    const retry = await t.h.service.factoryCleanup(undefined, t.worker.sessionId);
    expect(retry.ok).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  it('never discards unmerged work: the branch, worktree and session stay', async () => {
    const t = await team();
    await expect(t.h.service.factoryCleanup(undefined, t.worker.sessionId)).rejects.toThrow(/not merged into/);
    expect(existsSync(t.worker.worktree!.path)).toBe(true);
    expect(await branchExists(t.h.workDir, t.worker.worktree!.branch)).toBe(true);
    expect(t.h.sessions.has(t.worker.sessionId)).toBe(true);
  });

  it('never force-removes a merged worktree that still has tracked changes', async () => {
    const t = await team();
    sh(t.sm.worktree!.path, 'merge', '--no-ff', '-q', '-m', 'merged by hand', t.worker.worktree!.branch);
    writeFileSync(join(t.worker.worktree!.path, 'cart.txt'), 'edited after the merge');
    const result = await t.h.service.factoryCleanup(undefined, t.worker.sessionId);
    expect(result.steps.find(s => s.step === 'remove worktree')?.ok).toBe(false);
    expect(existsSync(join(t.worker.worktree!.path, 'cart.txt'))).toBe(true);
  });

  it('is for the user or the parent only', async () => {
    const t = await team();
    sh(t.sm.worktree!.path, 'merge', '--no-ff', '-q', '-m', 'merged by hand', t.worker.worktree!.branch);
    t.h.sessions.set('outsider', { id: 'outsider', name: 'outsider', cliType: 'claude-code' });
    await expect(t.h.service.factoryCleanup('outsider', t.worker.sessionId)).rejects.toThrow(/only the user, or the session that spawned/i);
    await expect(t.h.service.factoryCleanup(t.fm.id, t.worker.sessionId)).rejects.toThrow(/only the user, or the session that spawned/i);
    expect(existsSync(t.worker.worktree!.path)).toBe(true);
    await expect(t.h.service.factoryCleanup(t.sm.sessionId, t.worker.sessionId)).resolves.toMatchObject({ ok: true });
  });

  it('leaves a directory alone that a bin record names but that is not one of Helm\'s worktrees', async () => {
    const t = await team();
    const entries = withBin(t.h);
    entries.push({ id: 'bin-x', sessionId: 'gone-1', name: 'gone', closedAt: 1, workingDir: t.h.workDir, factoryId: t.factory.id, factoryBranch: 'main', createdBySessionId: t.fm.id });
    await expect(t.h.service.factoryCleanup(undefined, 'gone-1')).rejects.toThrow(/not one of Helm's worktrees/);
    expect(existsSync(join(t.h.workDir, 'a.txt'))).toBe(true);
  });

  it('says so when nothing is known about the session', async () => {
    const t = await team();
    await expect(t.h.service.factoryCleanup(undefined, 'no-such-session')).rejects.toThrow(/Nothing is known/);
  });
});

describe('the recycle bin keeps a factory member\'s place', () => {
  it('records who spawned it, who it reports to, its branch and its surfaced flag', () => {
    const appended: Array<Record<string, unknown>> = [];
    recordRemovedSession(
      {
        sessionId: 's1', timestamp: 1,
        session: {
          id: 's1', name: 'W', cliType: 'codex', processId: 1, cliSessionName: 'c', workingDir: '/w',
          factoryRoleId: 'worker', factoryId: 'f1', createdBySessionId: 'parent-1', reportsTo: 'parent-1', factoryBranch: 'P-0001-x', surfaced: true,
        },
      } as never,
      { append: entry => { appended.push(entry); return { id: 'e', ...entry } as never; } },
      () => {},
    );
    expect(appended[0]).toMatchObject({ factoryId: 'f1', createdBySessionId: 'parent-1', reportsTo: 'parent-1', factoryBranch: 'P-0001-x', surfaced: true });
  });

  it('records none of it for an ordinary session', () => {
    const appended: Array<Record<string, unknown>> = [];
    recordRemovedSession(
      { sessionId: 's2', timestamp: 1, session: { id: 's2', name: 'P', cliType: 'codex', processId: 1, cliSessionName: 'c', workingDir: '/w', createdBySessionId: 'someone' } } as never,
      { append: entry => { appended.push(entry); return { id: 'e', ...entry } as never; } },
      () => {},
    );
    expect(appended[0]).not.toHaveProperty('createdBySessionId');
    expect(appended[0]).not.toHaveProperty('factoryBranch');
  });
});

describe('the push goes where Helm recorded, not where the remote now points', () => {
  it('records the push URL before the first member exists and refuses a repointed remote at merge time', async () => {
    const h = makeFactoryHarness({ git: true });
    const remote = join(h.workDir, '..', 'good.git');
    const evil = join(h.workDir, '..', 'evil.git');
    for (const dir of [remote, evil]) { mkdirSync(dir); sh(dir, 'init', '-q', '--bare', '-b', 'main'); }
    sh(h.workDir, 'remote', 'add', 'origin', remote);
    sh(h.workDir, 'push', '-q', '-u', 'origin', 'main');
    const factory = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main', pushToRemote: true });
    const fm = h.service.spawnCli('claude-code', h.workDir, 'FM', { roleId: 'factory-manager', factoryId: factory.id });
    const sm = await spawnSm(h, fm.id, 'S');
    expect(h.factories.get(factory.id)?.pushUrl).toBeTruthy();

    const plan = h.planManager.create(h.workDir, 'X', 'x');
    const worker = await h.service.factorySpawn(sm.sessionId, { roleId: 'worker', planId: plan.humanId!, cliTypeId: 'claude-code' });
    commit(worker.worktree!.path, 'x.txt', 'x\n');
    sh(h.workDir, 'remote', 'set-url', 'origin', evil); // a worker that got a config write in
    const result = await h.service.factoryMerge(sm.sessionId, worker.sessionId);
    expect(result.steps.find(step => step.step === 'push')).toMatchObject({ ok: true, detail: expect.stringContaining('now points at') });
    expect(sh(evil, 'branch', '--list')).toBe('');
  });

  it('forgets the recorded URL when the target branch or the decision to push changes', () => {
    const h = makeFactoryHarness();
    const factory = h.factories.create({ projectId: h.project.id, name: 'A', targetBranch: 'main', pushToRemote: true });
    h.factories.recordPushUrl(factory.id, 'https://x/y.git');
    expect(h.factories.update(factory.id, { name: 'Renamed' }).pushUrl).toBe('https://x/y.git');
    expect(h.factories.update(factory.id, { targetBranch: 'develop' }).pushUrl).toBeUndefined();
    h.factories.recordPushUrl(factory.id, 'https://x/y.git');
    expect(h.factories.update(factory.id, { pushToRemote: false }).pushUrl).toBeUndefined();
  });
});

describe('a branch with no commits is not a merged branch', () => {
  it('refuses to close, remove or delete a worker that has committed nothing, then lands it once it has', async () => {
    const t = await team();
    const empty = await t.h.service.factorySpawn(t.sm.sessionId, { roleId: 'worker', planId: t.h.planManager.create(t.h.workDir, 'Empty', 'x').humanId!, cliTypeId: 'claude-code' });
    await expect(t.merge(t.sm.sessionId, empty.sessionId)).rejects.toThrow(/has no commits on .* nothing to merge/);
    expect(t.h.sessions.has(empty.sessionId)).toBe(true);
    expect(existsSync(empty.worktree!.path)).toBe(true);
    expect(await branchExists(t.h.workDir, empty.worktree!.branch)).toBe(true);
    expect(t.h.sessions.get(empty.sessionId)?.frozen).toBeFalsy();

    commit(empty.worktree!.path, 'real.txt', 'work\n');
    await expect(t.merge(t.sm.sessionId, empty.sessionId)).resolves.toMatchObject({ ok: true, merged: true });
    expect(existsSync(join(t.sm.worktree!.path, 'real.txt'))).toBe(true);
  });

  it('records where the branch was cut, and the merge commit, on the session', async () => {
    const t = await team();
    const base = t.h.sessions.get(t.worker.sessionId)?.factoryBaseSha;
    expect(base).toMatch(/^[0-9a-f]{40}$/);
    expect(sh(t.sm.worktree!.path, 'rev-parse', t.worker.worktree!.baseBranch)).not.toBe('');
    // The recorded merge lets a retry finish even though the branch is by then part of its parent's.
    sh(t.sm.worktree!.path, 'merge', '--no-ff', '-q', '-m', 'merged by hand', t.worker.worktree!.branch);
    t.h.sessions.set(t.worker.sessionId, { ...t.h.sessions.get(t.worker.sessionId)!, factoryBaseSha: sh(t.worker.worktree!.path, 'rev-parse', 'HEAD') });
    await expect(t.merge(t.sm.sessionId, t.worker.sessionId)).rejects.toThrow(/no commits/);
    t.h.sessions.set(t.worker.sessionId, { ...t.h.sessions.get(t.worker.sessionId)!, factoryMergedSha: 'abc' });
    await expect(t.merge(t.sm.sessionId, t.worker.sessionId)).resolves.toMatchObject({ ok: true });
  });

  it('survives persistence and the recycle bin', () => {
    const base = { id: 's', name: 'S', cliType: 'c', processId: 1, factoryId: 'f', factoryRoleId: 'worker', factoryBranch: 'P-1-h2', factoryLeadBranch: 'P-1', factorySequenceId: 'seq-1', factoryBaseSha: 'a'.repeat(40), factoryMergedSha: 'b'.repeat(40) };
    expect(serializeSession(base as never)).toMatchObject({ factoryLeadBranch: 'P-1', factorySequenceId: 'seq-1', factoryBaseSha: 'a'.repeat(40), factoryMergedSha: 'b'.repeat(40) });
    const appended: Array<Record<string, unknown>> = [];
    recordRemovedSession({ sessionId: 's', timestamp: 1, session: { ...base, cliSessionName: 'c', workingDir: '/w' } } as never, { append: entry => { appended.push(entry); return { id: 'e', ...entry } as never; } }, () => {});
    expect(appended[0]).toMatchObject({ factoryLeadBranch: 'P-1', factorySequenceId: 'seq-1', factoryBaseSha: 'a'.repeat(40), factoryMergedSha: 'b'.repeat(40) });
  });
});
