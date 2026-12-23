/** factory_merge and the close gate, against real temp git repositories. */
import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { HARD_DENY_TOOLS } from '../../src/mcp/peer/inbound-call-gate.js';
import { branchExists, quarantineRoot, worktreePathFor } from '../../src/session/factory-git.js';
import { SessionManager } from '../../src/session/manager.js';
import { MemoryManager } from '../../src/session/memory-manager.js';
import { isPlanClosed } from '../../src/session/closed-plan-notes.js';
import { commit, makeFactoryHarness, sh, team } from './factory-harness.js';
import { holdDir } from './hold-dir.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Real git repositories: slow under a loaded full-suite run.
vi.setConfig({ testTimeout: 60_000 });

describe('factory_merge: a worker into its sequence manager', () => {
  it('merges into the parent\'s branch, then removes worktree and branch, closes the worker and completes the plan', async () => {
    const { h, plan, sm, worker, merge } = await team();
    const memories = new MemoryManager({
      resolveSessionProject: () => h.project.id,
      resolveSessionPlan: () => plan.id,
      isPlanClosed: id => isPlanClosed(h.planManager.getItem(id)),
    });
    memories.createForSession('w', { kind: 'guess', tldr: 'a hunch', content: '' });
    expect(memories.listRecordsForSession('w')).toHaveLength(1);
    const result = await merge(sm.sessionId, worker.sessionId);

    expect(result.ok).toBe(true);
    expect(result).toMatchObject({ handoverMissing: true });
    expect(h.planManager.getItem(plan.id)?.completionNotes).toContain('by factory_merge');
    expect(memories.listRecordsForSession('w')).toEqual([]); // its open guess left recall, as with plan_complete
    expect(result.steps.map(s => [s.step, s.ok])).toEqual([
      ['merge', true], ['push', true], ['close session', true], ['remove worktree', true], ['delete branch', true], ['reconcile', true], ['complete plan', true],
    ]);
    expect(existsSync(join(sm.worktree!.path, 'cart.txt'))).toBe(true);
    expect(existsSync(join(h.workDir, 'cart.txt'))).toBe(false); // main is untouched until the SM is merged
    expect(existsSync(worker.worktree!.path)).toBe(false);
    expect(await branchExists(h.workDir, worker.worktree!.branch)).toBe(false);
    expect(h.sessions.has(worker.sessionId)).toBe(false);
    expect(h.planManager.getItem(plan.id)?.status).toBe('done');
    expect(h.projectStore.getById(h.project.id)?.alternatePaths?.length).toBe(1); // only the SM's worktree is left
    expect(h.factories.list()[0].merges).toEqual([{
      state: 'merged', from: worker.worktree!.branch, into: sm.worktree!.branch, sha: sh(sm.worktree!.path, 'rev-parse', 'HEAD'), push: 'local', at: expect.any(Number), planId: plan.id,
    }]);
  });

  it('does not push a merge that does not land on the target branch, even with pushToRemote on', async () => {
    const { h, sm, worker, merge } = await team({ pushToRemote: true });
    const result = await merge(sm.sessionId, worker.sessionId);
    expect(result.steps.find(s => s.step === 'push')).toMatchObject({ ok: true, detail: expect.stringContaining('not the target') });
    expect(sh(h.workDir, 'log', '-1', '--format=%s')).toBe('init');
  });

  it('is reachable only by the worker\'s parent', async () => {
    const { h, fm, sm, worker, merge } = await team();
    await expect(merge(fm.id, worker.sessionId)).rejects.toThrow(/only .* that spawned it/);
    await expect(merge(worker.sessionId, worker.sessionId)).rejects.toThrow(/only .* that spawned it/);
    expect(existsSync(worker.worktree!.path)).toBe(true);
    expect(sm.sessionId).toBeDefined();
    expect(HARD_DENY_TOOLS.has('factory_merge')).toBe(true);
    void h;
  });

  it('merges past untracked and ignored leftovers, notes them, and force-removes the merged worktree (UAT U6/U7)', async () => {
    const { h, sm, worker, merge } = await team();
    const dir = worker.worktree!.path;
    commit(dir, '.gitignore', '__pycache__/\n');
    mkdirSync(join(dir, '__pycache__'));
    writeFileSync(join(dir, '__pycache__', 'mod.pyc'), 'x');
    writeFileSync(join(dir, 'scratch.txt'), 'x');
    const result = await merge(sm.sessionId, worker.sessionId);
    expect(result.ok).toBe(true);
    expect(result.steps.every(step => step.ok)).toBe(true);
    expect(result.steps.find(s => s.step === 'untracked files')?.detail).toContain('scratch.txt');
    const removed = result.steps.find(s => s.step === 'remove worktree')?.detail;
    expect(removed).toContain('__pycache__/');
    expect(removed).toContain('scratch.txt');
    expect(existsSync(dir)).toBe(false);
    expect(await branchExists(h.workDir, worker.worktree!.branch)).toBe(false);
  });

  it.each([undefined, 'worker finished it', 'worker finished it\n\nLearned this'])('preserves handover once with previous notes %s', async previous => {
    const { h, plan, sm, worker } = await team();
    if (previous) expect(h.planManager.completeItem(plan.id, previous)).toBeTruthy();
    const result = await callMcpTool({ service: h.service } as McpToolDispatcherDeps, 'factory_merge',
      { sessionId: worker.sessionId, handover: ' Learned this ' }, { sessionId: sm.sessionId });
    expect(result).toMatchObject({ merged: true });
    expect(result).not.toHaveProperty('handoverMissing');
    const notes = h.planManager.getItem(plan.id)?.completionNotes;
    expect(notes).toContain('by factory_merge');
    if (previous) expect(notes).toContain('worker finished it');
    expect(notes?.match(/Learned this/g)).toHaveLength(1);
  });

  it('treats a plan the worker already marked done as completed (UAT U8)', async () => {
    const { h, plan, sm, worker, merge } = await team();
    h.planManager.setState(plan.id, 'coding');
    expect(h.planManager.completeItem(plan.id, 'worker finished it')).not.toBeNull();
    const result = await merge(sm.sessionId, worker.sessionId);
    expect(result.steps.find(s => s.step === 'complete plan')).toMatchObject({ ok: true, detail: expect.stringContaining('already done') });
  });

  it('lands an archived completed plan, records its merge note, and does not complete it again', async () => {
    const { h, plan, sm, worker, merge } = await team();
    const completed = vi.fn();
    h.planManager.on('plan:completed', completed);
    h.planManager.setState(plan.id, 'coding');
    expect(h.planManager.completeItem(plan.id, 'worker finished it')).not.toBeNull();
    const eventCount = completed.mock.calls.length;
    expect(h.planManager.delete(plan.id)).toBe(true);
    expect(h.sessionManager.getSession(worker.sessionId)?.currentPlanId).toBe(plan.id);

    const result = await merge(sm.sessionId, worker.sessionId);

    expect(result.steps.every(step => step.ok)).toBe(true);
    expect(result.steps.find(step => step.step === 'complete plan')).toMatchObject({ ok: true });
    expect(h.planManager.getItem(plan.id)).toMatchObject({ archivedAt: expect.any(Number), status: 'done' });
    expect(h.planManager.getItem(plan.id)?.completionNotes).toContain('worker finished it');
    expect(h.planManager.getItem(plan.id)?.completionNotes).toContain('by factory_merge');
    expect(completed).toHaveBeenCalledTimes(eventCount);
  });

  it('merges an archived unfinished plan after its live session pointer is cleared, without completing it', async () => {
    const { h, plan, sm, worker, merge } = await team();
    const originalStatus = plan.status;
    expect(h.planManager.delete(plan.id)).toBe(true);
    // profile-runtime-factory clears every matching SessionInfo.currentPlanId on this archive event.
    h.sessions.set(worker.sessionId, { ...h.sessions.get(worker.sessionId)!, currentPlanId: undefined });

    const result = await merge(sm.sessionId, worker.sessionId);

    expect(result.ok).toBe(true);
    expect(result.steps.every(step => step.ok)).toBe(true);
    expect(result.steps.some(step => step.step === 'complete plan')).toBe(false);
    expect(h.planManager.getItem(plan.id)).toMatchObject({ archivedAt: expect.any(Number), status: originalStatus });
    expect(h.planManager.getItem(plan.id)?.status).not.toBe('done');
    expect(h.factories.list()[0].merges[0]).not.toHaveProperty('planId');
  });

  it('refuses a worker with uncommitted changes and touches nothing', async () => {
    const { h, sm, worker, merge } = await team();
    writeFileSync(join(worker.worktree!.path, 'cart.txt'), 'wip');
    await expect(merge(sm.sessionId, worker.sessionId)).rejects.toThrow(/uncommitted/);
    expect(existsSync(worker.worktree!.path)).toBe(true);
    expect(h.sessions.has(worker.sessionId)).toBe(true);
    expect(await branchExists(h.workDir, worker.worktree!.branch)).toBe(true);
  });

  it('stops on a conflict, returns it, and leaves worktree, branch and session in place', async () => {
    const { h, sm, worker, merge } = await team();
    commit(sm.worktree!.path, 'cart.txt', 'sequence manager version\n');
    const result = await merge(sm.sessionId, worker.sessionId);
    expect(result).toMatchObject({ ok: false, merged: false, conflicts: ['cart.txt'] });
    expect(result.steps).toHaveLength(1);
    expect(existsSync(worker.worktree!.path)).toBe(true);
    expect(await branchExists(h.workDir, worker.worktree!.branch)).toBe(true);
    expect(h.sessions.has(worker.sessionId)).toBe(true);
    expect(sh(sm.worktree!.path, 'status', '--porcelain')).toBe('');
  });

  it('refuses a sequence manager that still has live workers', async () => {
    const { fm, sm, merge } = await team();
    await expect(merge(fm.id, sm.sessionId)).rejects.toThrow(/live session/);
  });
});

describe('leftover empty worktree directories (UAT U20)', () => {
  it('a merge deletes empty orphans, quarantines ones with content, and drops missing worktree dir entries', async () => {
    const { h, sm, worker, merge } = await team();
    const stray = worktreePathFor(h.workDir, 'P-9-gone');
    const orphan = worktreePathFor(h.workDir, 'P-8-crashed');
    const missing = worktreePathFor(h.workDir, 'P-7-vanished');
    mkdirSync(stray);
    mkdirSync(orphan);
    writeFileSync(join(orphan, 'evidence.txt'), 'x');
    const projectId = h.project.id;
    h.projectStore.addDirectory(projectId, missing);
    const listsMissing = () => (h.projectStore.getById(projectId)?.alternatePaths ?? []).some(p => /p-7-vanished$/i.test(p));
    expect(listsMissing()).toBe(true);
    const result = await merge(sm.sessionId, worker.sessionId);
    expect(result.ok).toBe(true);
    expect(existsSync(stray)).toBe(false);
    expect(existsSync(orphan)).toBe(false);
    const quarantined = readdirSync(quarantineRoot(h.workDir));
    expect(quarantined).toHaveLength(1);
    expect(readdirSync(join(quarantineRoot(h.workDir), quarantined[0]))).toEqual(['evidence.txt']);
    expect(result.steps.find(s => s.step === 'reconcile')?.detail).toMatch(/quarantined .*P-8-crashed/);
    expect(listsMissing()).toBe(false);
    expect(existsSync(sm.worktree!.path)).toBe(true);
  });

  it('factory_reconcile: the FM or user runs it on demand and sees what remains; a worker is refused', async () => {
    const { h, factory, fm, sm, worker } = await team();
    const orphan = worktreePathFor(h.workDir, 'P-6-crashed');
    mkdirSync(orphan);
    writeFileSync(join(orphan, 'x.txt'), 'x');
    await expect(h.service.factoryReconcile(worker.sessionId, factory.id)).rejects.toThrow(/user or this factory's manager/);
    const report = await h.service.factoryReconcile(fm.sessionId, factory.id);
    expect(report.quarantined.map(q => q.from.toLowerCase())).toEqual([orphan.toLowerCase()]);
    expect(report.worktrees.map(w => w.session).sort()).toEqual([sm, worker].map(m => h.sessionManager.getSession(m.sessionId)!.name).sort());
    expect((await h.service.factoryReconcile(undefined, factory.id)).quarantined).toEqual([]);
  });

  it('a member session closing sweeps them too', async () => {
    const { h, worker } = await team();
    const stray = worktreePathFor(h.workDir, 'S-gone');
    mkdirSync(stray);
    h.sessionManager.removeSession(worker.sessionId, { force: true });
    await vi.waitFor(() => expect(existsSync(stray)).toBe(false), { timeout: 5_000 });
    expect(existsSync(worker.worktree!.path)).toBe(true);
  });

  it.skipIf(process.platform !== 'win32')('retries one a process still holds until it lets go, without user action (UAT U25)', async () => {
    const { h, worker } = await team();
    const stray = worktreePathFor(h.workDir, 'review-P-9-held');
    mkdirSync(stray);
    const holder = holdDir(stray);
    h.sessionManager.removeSession(worker.sessionId, { force: true });
    await h.service.factorySwept(); // settles the sweep in flight, not the retries it scheduled
    expect(existsSync(stray)).toBe(true);
    await holder.release();
    await vi.waitFor(() => expect(existsSync(stray)).toBe(false), { timeout: 5_000 });
  });
});

describe('factory_merge: a child that is still working (UAT U21)', () => {
  it('waits for an active child to go idle, then merges', async () => {
    const { h, sm, worker, merge } = await team();
    h.service.setFactoryMergeIdleWait(5_000);
    h.sessionManager.updateSession(worker.sessionId, { activityLevel: 'active' });
    const pending = merge(sm.sessionId, worker.sessionId);
    setTimeout(() => h.sessionManager.updateSession(worker.sessionId, { activityLevel: 'idle' }), 20);
    expect((await pending).ok).toBe(true);
  });

  it('refuses after the wait, says Helm will message, and messages the caller once when the child goes idle', async () => {
    const { h, sm, worker, merge } = await team();
    h.service.setFactoryMergeIdleWait(10);
    const name = h.sessions.get(worker.sessionId)!.name as string;
    h.sessionManager.updateSession(worker.sessionId, { activityLevel: 'active' });
    await expect(merge(sm.sessionId, worker.sessionId)).rejects.toThrow(/still working.*Helm will message you/s);
    await expect(merge(sm.sessionId, worker.sessionId)).rejects.toThrow(/still working/);
    const notices = () => h.delivered.filter(d => d.sessionId === sm.sessionId && /is idle: call factory_merge again/.test(d.text));
    expect(notices()).toEqual([]);

    h.sessionManager.updateSession(worker.sessionId, { activityLevel: 'idle' });
    h.sessionManager.updateSession(worker.sessionId, { activityLevel: 'active' });
    h.sessionManager.updateSession(worker.sessionId, { activityLevel: 'idle' });
    await vi.waitFor(() => expect(notices()).toHaveLength(1));
    expect(notices()[0].text).toContain(name);
  });
});

describe('factory_merge: a sequence manager into the factory manager', () => {
  async function landed(pushToRemote: boolean) {
    const t = await team({ pushToRemote });
    await t.merge(t.sm.sessionId, t.worker.sessionId);
    return t;
  }

  it('lands on the target branch in the main checkout, and pushes it when pushToRemote is on', async () => {
    const t = await team({ pushToRemote: true });
    const remote = join(t.h.workDir, '..', 'remote.git');
    mkdirSync(remote);
    sh(remote, 'init', '-q', '--bare', '-b', 'main');
    sh(t.h.workDir, 'remote', 'add', 'origin', remote);
    sh(t.h.workDir, 'push', '-q', '-u', 'origin', 'main');
    await t.merge(t.sm.sessionId, t.worker.sessionId);

    const result = await t.merge(t.fm.id, t.sm.sessionId);
    expect(result.ok).toBe(true);
    expect(result.steps.find(s => s.step === 'push')).toMatchObject({ ok: true, detail: expect.stringContaining('origin') });
    expect(existsSync(join(t.h.workDir, 'cart.txt'))).toBe(true);
    expect(sh(remote, 'rev-parse', 'main')).toBe(sh(t.h.workDir, 'rev-parse', 'main'));
    expect(t.h.factories.list()[0].merges?.at(-1)).toMatchObject({ into: 'main', push: 'ok', sha: sh(t.h.workDir, 'rev-parse', 'main') });
    expect(existsSync(t.sm.worktree!.path)).toBe(false);
  });

  it('leaves the remote alone when pushToRemote is off', async () => {
    const t = await landed(false);
    const result = await t.merge(t.fm.id, t.sm.sessionId);
    expect(result.steps.find(s => s.step === 'push')).toMatchObject({ ok: true, detail: expect.stringContaining('pushToRemote is off') });
    expect(t.h.factories.list()[0].merges?.at(-1)).toMatchObject({ into: 'main', push: 'off' });
  });

  it('reports a failed push but keeps the merge and finishes the cleanup', async () => {
    const t = await landed(true);
    sh(t.h.workDir, 'remote', 'add', 'origin', join(t.h.workDir, '..', 'does-not-exist.git'));
    sh(t.h.workDir, 'config', 'branch.main.remote', 'origin');
    sh(t.h.workDir, 'config', 'branch.main.merge', 'refs/heads/main');
    const result = await t.merge(t.fm.id, t.sm.sessionId);
    expect(result.ok).toBe(true);
    expect(result.steps.find(s => s.step === 'push')).toMatchObject({ ok: false });
    expect(t.h.factories.list()[0].merges?.at(-1)).toMatchObject({ into: 'main', push: 'failed', error: expect.any(String) });
    expect(existsSync(join(t.h.workDir, 'cart.txt'))).toBe(true);
    expect(existsSync(t.sm.worktree!.path)).toBe(false);
    expect(t.h.sessions.has(t.sm.sessionId)).toBe(false);
  });

  it('refuses when the main checkout is on another branch, changing nothing', async () => {
    const t = await landed(false);
    sh(t.h.workDir, 'checkout', '-q', '-b', 'side');
    await expect(t.merge(t.fm.id, t.sm.sessionId)).rejects.toThrow(/is on "side"/);
    expect(existsSync(t.sm.worktree!.path)).toBe(true);
  });

  it('tells the factory manager to ask the user, and exactly what to ask, when the main checkout is not ready', async () => {
    const t = await landed(false);
    sh(t.h.workDir, 'checkout', '-q', '-b', 'side');
    const wrongBranch = await t.merge(t.fm.id, t.sm.sessionId).catch((e: Error) => e.message);
    expect(wrongBranch).toContain('factory_ask');
    expect(wrongBranch).toContain('git switch main');
    expect(wrongBranch).toContain('call factory_merge again');
    expect(wrongBranch).toContain('Nothing was merged');

    sh(t.h.workDir, 'checkout', '-q', 'main');
    writeFileSync(join(t.h.workDir, 'a.txt'), 'dirty\n');
    const dirty = await t.merge(t.fm.id, t.sm.sessionId).catch((e: Error) => e.message);
    expect(dirty).toContain('factory_ask');
    expect(dirty).toMatch(/commit or stash/);

    sh(t.h.workDir, 'checkout', '--', 'a.txt');
    await expect(t.merge(t.fm.id, t.sm.sessionId)).resolves.toMatchObject({ ok: true });
  });
});

describe('close gate: every close path asks the same guard', () => {
  it('stops a plain removal of the session (the desktop UI\'s session:remove) and lets Helm\'s own cleanup through', async () => {
    const { h, worker, sm } = await team();
    const manager = new SessionManager();
    manager.setCloseGuard(session => h.service.closeBlockFor(session));
    for (const id of [worker.sessionId, sm.sessionId]) manager.addSession({ ...h.sessions.get(id)! } as never);

    expect(() => manager.removeSession(worker.sessionId)).toThrow(/factory_merge/);
    expect(manager.closeBlock(worker.sessionId)).toMatch(/still has its worktree/);
    expect(manager.hasSession(worker.sessionId)).toBe(true);
    // The process having exited, and Helm's own cleanup, are not user closes.
    expect(() => manager.removeSession(worker.sessionId, { force: true })).not.toThrow();
    expect(() => manager.removeSession(sm.sessionId, { skipCloseGuard: true })).not.toThrow();
  });

  it('blocks the close whether the worktree is clean or dirty, and lifts once the worktree is gone', async () => {
    const { h, sm, worker, merge } = await team();
    expect(h.service.closeBlockFor(h.sessions.get(worker.sessionId)! as never)).toMatch(/still has its worktree/);
    writeFileSync(join(worker.worktree!.path, 'wip.txt'), 'x');
    expect(h.service.closeBlockFor(h.sessions.get(worker.sessionId)! as never)).toMatch(/still has its worktree/);
    sh(worker.worktree!.path, 'add', '-A'); sh(worker.worktree!.path, 'commit', '-q', '-m', 'wip');
    await merge(sm.sessionId, worker.sessionId);
    expect(h.sessions.has(worker.sessionId)).toBe(false);
  });
});

describe('close gate', () => {
  it('refuses to close a branch session while its worktree exists, naming factory_merge', async () => {
    const { h, worker, sm } = await team();
    await expect(h.service.closeSession(worker.sessionId)).rejects.toThrow(/factory_merge/);
    await expect(h.service.closeSession(sm.sessionId)).rejects.toThrow(/worktree/);
    expect(h.sessions.has(worker.sessionId)).toBe(true);
  });

  it('leaves adhoc sessions and branchless reviewers closable', async () => {
    const { h, sm, plan, worker } = await team();
    const adhoc = h.service.spawnCli('claude-code', h.workDir, 'Plain', {});
    const reviewer = await h.service.factorySpawn(sm.sessionId, { planId: plan.humanId!, roleId: 'reviewer', cliTypeId: 'claude-code', reviewOf: worker.sessionId });
    await expect(h.service.closeSession(adhoc.id)).resolves.toMatchObject({ ok: true });
    await expect(h.service.closeSession(reviewer.sessionId)).resolves.toMatchObject({ ok: true });
    // It stood in the worker's worktree: that stays.
    expect(existsSync(worker.worktree!.path)).toBe(true);
  });

  it('reaches the same refusal through the session_close tool', async () => {
    const { h, worker, sm } = await team();
    const deps: McpToolDispatcherDeps = { service: h.service, setPlanStateWithValidation: () => ({}), completePlanWithValidation: () => ({}) };
    // The parent is inside the seal, so it reaches the close gate; a session outside the factory is stopped by the seal first.
    await expect(callMcpTool(deps, 'session_close', { sessionId: worker.sessionId }, { sessionId: sm.sessionId })).rejects.toThrow(/factory_merge/);
    await expect(callMcpTool(deps, 'session_close', { sessionId: worker.sessionId, force: true }, { sessionId: sm.sessionId })).rejects.toThrow(/factory_merge/);
    await expect(callMcpTool(deps, 'session_close', { sessionId: worker.sessionId }, { sessionId: 'x' })).rejects.toThrow(/only its factory manager is reachable/);
  });
});

describe('the close gate fails closed, and does not run git on the main process', () => {
  it('stops a plain removal of a member through the harness session table, which now honours the guard like the real one', async () => {
    const { h, worker } = await team();
    expect(() => h.sessionManager.removeSession(worker.sessionId)).toThrow(/factory_merge/);
    expect(h.sessions.has(worker.sessionId)).toBe(true);
    expect(() => h.sessionManager.removeSession(worker.sessionId, { skipCloseGuard: true })).not.toThrow();
  });

  it('keeps a worktree member from being closed once its factory or project is gone, while the worktree is still on disk', async () => {
    const { h, worker } = await team();
    const orphan = { ...h.sessions.get(worker.sessionId)!, id: 'orphan', name: 'orphan', factoryId: 'factory-that-was-deleted' };
    h.sessions.set('orphan', orphan);
    expect(h.service.closeBlockFor(orphan as never)).toMatch(/factory or project no longer exists.*factory_cleanup/);
    expect(() => h.sessionManager.removeSession('orphan')).toThrow(/no longer exists/);
    // Without a worktree on disk, or with no factory branch, there is nothing to strand.
    expect(h.service.closeBlockFor({ ...orphan, workingDir: join(h.workDir, 'not-a-worktree') } as never)).toBeNull();
    expect(h.service.closeBlockFor({ ...orphan, factoryBranch: undefined } as never)).toBeNull();
  });

  it('names no dirtiness: the answer is the same for a clean and a dirty worktree, with no git call behind it', async () => {
    const { h, worker } = await team();
    const clean = h.service.closeBlockFor(h.sessions.get(worker.sessionId) as never);
    writeFileSync(join(worker.worktree!.path, 'wip.txt'), 'x');
    expect(h.service.closeBlockFor(h.sessions.get(worker.sessionId) as never)).toBe(clean);
    expect(clean).not.toMatch(/uncommitted/);
  });
});
