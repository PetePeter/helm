/** factory_sync, and factory_commit concluding one, over real git: conflicts are met in the worker's branch. */
import { describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { HARD_DENY_TOOLS } from '../../src/mcp/peer/inbound-call-gate.js';
import { commit, sh, team, trunkTeam } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 });

const head = (dir: string) => sh(dir, 'rev-parse', 'HEAD');

/** The trunk team after the target changed the file the worker added: syncing it conflicts. */
async function conflicting() {
  const t = await trunkTeam();
  commit(t.h.workDir, 'cart.txt', 'trunk version\n');
  return { ...t, dir: t.worker.worktree!.path };
}

describe('factory_sync: bringing the target branch into a worker\'s branch', () => {
  it('merges it in when the worker has commits, keeps those commits, and is then up to date', async () => {
    const { h, worker } = await trunkTeam();
    const dir = worker.worktree!.path;
    const own = head(dir);
    commit(h.workDir, 'other.txt', 'landed meanwhile\n');

    const result = await h.service.factorySync(worker.sessionId);
    expect(result).toMatchObject({ ok: true, outcome: 'merged', detail: expect.stringContaining('affected checks'), from: 'main', branch: worker.worktree!.branch, sha: head(dir) });
    expect(sh(dir, 'rev-parse', 'HEAD^1')).toBe(own);
    expect(sh(dir, 'rev-parse', 'HEAD^2')).toBe(head(h.workDir));
    await expect(h.service.factorySync(worker.sessionId)).resolves.toMatchObject({ ok: true, outcome: 'up-to-date', detail: expect.stringContaining('Reuse'), sha: head(dir) });
  });

  it('fast-forwards a worker with no commits, which factory_merge then still calls empty', async () => {
    const t = await trunkTeam();
    const plan = t.h.planManager.create(t.h.workDir, 'Idle', 'x');
    const idle = await t.h.service.factorySpawn(t.sm.sessionId, { roleId: 'worker', planId: plan.humanId!, cliTypeId: 'claude-code' });
    commit(t.h.workDir, 'other.txt', 'x\n');
    await expect(t.h.service.factorySync(idle.sessionId)).resolves.toMatchObject({ outcome: 'fast-forward', sha: head(t.h.workDir) });
    await expect(t.merge(t.sm.sessionId, idle.sessionId)).rejects.toThrow(/nothing to merge/);
    expect(t.h.sessions.has(idle.sessionId)).toBe(true);
  });

  it('syncs from the S- branch for a worker under an older sequence manager, and from the target for that manager', async () => {
    const { h, sm, worker } = await team();
    commit(sm.worktree!.path, 'seq.txt', 'x\n');
    commit(h.workDir, 'trunk.txt', 'x\n');
    await expect(h.service.factorySync(worker.sessionId)).resolves.toMatchObject({ outcome: 'merged', from: 'S-checkout' });
    expect(existsSync(join(worker.worktree!.path, 'trunk.txt'))).toBe(false);
    await expect(h.service.factorySync(sm.sessionId)).resolves.toMatchObject({ outcome: 'merged', from: 'main' });
  });
});

describe('factory_sync: who and when', () => {
  it('is for the member or its parent, has nothing to do for a manager, and never serves a peer', async () => {
    const { h, fm, sm, worker } = await trunkTeam();
    await expect(h.service.factorySync(sm.sessionId, worker.sessionId)).resolves.toMatchObject({ outcome: 'up-to-date' });
    await expect(h.service.factorySync(fm.id, worker.sessionId)).rejects.toThrow(/or the session that spawned it/);
    await expect(h.service.factorySync(sm.sessionId)).rejects.toThrow(/no branch of its own to sync/);
    expect(HARD_DENY_TOOLS.has('factory_sync')).toBe(true);
    const deps: McpToolDispatcherDeps = { service: h.service, setPlanStateWithValidation: () => ({}), completePlanWithValidation: () => ({}) };
    await expect(callMcpTool(deps, 'factory_sync', {}, { sessionId: worker.sessionId })).resolves.toMatchObject({ outcome: 'up-to-date' });
  });

  it('refuses uncommitted changes, another branch, and a live reviewer in the worktree', async () => {
    const { h, sm, worker, plan } = await trunkTeam();
    const dir = worker.worktree!.path;
    commit(h.workDir, 'other.txt', 'x\n');
    const before = head(dir);
    writeFileSync(join(dir, 'cart.txt'), 'wip');
    await expect(h.service.factorySync(worker.sessionId)).rejects.toThrow(/uncommitted changes/);
    sh(dir, 'checkout', '--', 'cart.txt');

    sh(dir, 'checkout', '-q', '-b', 'detour');
    await expect(h.service.factorySync(worker.sessionId)).rejects.toThrow(/not its recorded branch/);
    sh(dir, 'checkout', '-q', worker.worktree!.branch);

    const reviewer = await h.service.factorySpawn(sm.sessionId, { roleId: 'reviewer', planId: plan.humanId!, reviewOf: worker.sessionId, cliTypeId: 'claude-code' });
    await expect(h.service.factorySync(worker.sessionId)).rejects.toThrow(/Reviewer .* is testing/);
    expect(head(dir)).toBe(before);
    await h.service.closeSession(reviewer.sessionId, { force: true });
    await expect(h.service.factorySync(worker.sessionId)).resolves.toMatchObject({ ok: true });
  });

  it('refuses a parent while the worker is working and messages it when the worker goes idle', async () => {
    const { h, sm, worker } = await trunkTeam();
    h.service.setFactoryMergeIdleWait(10);
    h.sessionManager.updateSession(worker.sessionId, { activityLevel: 'active' });
    await expect(h.service.factorySync(sm.sessionId, worker.sessionId)).rejects.toThrow(/still working.*call factory_sync again/s);
    // The worker's own call arrives while it is active, of course.
    await expect(h.service.factorySync(worker.sessionId)).resolves.toMatchObject({ ok: true });
    h.sessionManager.updateSession(worker.sessionId, { activityLevel: 'idle' });
    await vi.waitFor(() => expect(h.delivered.some(d => d.sessionId === sm.sessionId && /is idle: call factory_sync again/.test(d.text))).toBe(true));
  });
});

describe('factory_sync: conflicts', () => {
  it('called by the parent changes nothing and returns the files', async () => {
    const { h, sm, worker, dir } = await conflicting();
    const before = head(dir);
    await expect(h.service.factorySync(sm.sessionId, worker.sessionId)).resolves.toMatchObject({ ok: false, outcome: 'conflicts', conflicts: ['cart.txt'] });
    expect(head(dir)).toBe(before);
    expect(sh(dir, 'status', '--porcelain')).toBe('');
    expect(readFileSync(join(dir, 'cart.txt'), 'utf8')).toBe('cart\n');
  });

  it('called by the worker stays open until factory_commit concludes it, and factory_commit refuses leftover markers', async () => {
    const { h, sm, worker, dir, merge } = await conflicting();
    const trunk = head(h.workDir);
    await expect(h.service.factorySync(worker.sessionId)).resolves.toMatchObject({ ok: false, conflicts: ['cart.txt'], detail: expect.stringContaining('factory_commit') });
    expect(head(h.workDir)).toBe(trunk);
    await expect(h.service.factorySync(worker.sessionId)).rejects.toThrow(/already waiting to be concluded/);
    await expect(merge(sm.sessionId, worker.sessionId)).rejects.toThrow(/uncommitted changes/);

    await expect(h.service.factoryCommit(worker.sessionId, 'resolve')).rejects.toThrow(/Conflict markers are still in cart\.txt/);
    sh(dir, 'add', '-A'); // staging them does not hide them
    await expect(h.service.factoryCommit(worker.sessionId, 'resolve')).rejects.toThrow(/Conflict markers are still in cart\.txt/);

    writeFileSync(join(dir, 'cart.txt'), 'both\n');
    const { sha } = await h.service.factoryCommit(worker.sessionId, 'resolve');
    expect(sh(dir, 'rev-parse', `${sha}^2`)).toBe(trunk);
    await expect(merge(sm.sessionId, worker.sessionId)).resolves.toMatchObject({ ok: true, merged: true });
    expect(readFileSync(join(h.workDir, 'cart.txt'), 'utf8')).toBe('both\n');
  });

  it('concludes a merge resolved to exactly the worker\'s own side, which changes no file', async () => {
    const { h, worker, dir } = await conflicting();
    await h.service.factorySync(worker.sessionId);
    writeFileSync(join(dir, 'cart.txt'), 'cart\n');
    await h.service.factoryCommit(worker.sessionId, 'keep ours');
    expect(sh(dir, 'rev-parse', 'HEAD^2')).toBe(head(h.workDir));
    await expect(h.service.factoryCommit(worker.sessionId, 'again')).rejects.toThrow(/Nothing to commit/);
  });

  it('does not take a heading underline, or a marker in a file that never conflicted, for a conflict', async () => {
    const { h, worker, dir } = await conflicting();
    commit(h.workDir, 'guide.md', '<<<<<<< how a marker looks\n');
    await h.service.factorySync(worker.sessionId);
    writeFileSync(join(dir, 'cart.txt'), 'Cart\n=======\n');
    await expect(h.service.factoryCommit(worker.sessionId, 'resolve')).resolves.toMatchObject({ ok: true });
  });
});
