/** Huddles: several workers on one plan, against real temp git repositories. */
import { describe, expect, it, vi } from 'vitest';
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join as joinPath } from 'node:path';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { branchExists, quarantineRoot } from '../../src/session/factory-git.js';
import { planHuddle } from '../../src/session/plan-huddle.js';
import { serializeSession } from '../../src/session/session-persistence.js';
import { commit, sh, trunkTeam } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Real git repositories: slow under a loaded full-suite run.
vi.setConfig({ testTimeout: 60_000 });

/** The usual team (its worker has one commit) with room for a whole huddle. */
async function huddleTeam() {
  const t = await trunkTeam();
  t.h.factories.update(t.factory.id, { maxWorkers: 8 });
  const spawn = (extra: Record<string, unknown> = {}) =>
    t.h.service.factorySpawn(t.sm.sessionId, { planId: t.plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code', ...extra });
  const onPlan = () => planHuddle(t.h.planManager.getItem(t.plan.id)!, id => t.h.sessions.get(id) as never);
  return { ...t, spawn, join: () => spawn({ joinHuddle: true }), onPlan };
}

describe('joining a huddle', () => {
  it('refuses a second worker unless it says it joins, and leaves the first alone', async () => {
    const { h, plan, worker, spawn } = await huddleTeam();
    const before = h.sessions.size;
    await expect(spawn()).rejects.toThrow(/already has a live worker.*joinHuddle/);
    // It put its claim down, but still sits in the plan's worktree: a second worker would share its files.
    h.planManager.releaseClaim(plan.id, worker.sessionId);
    await expect(spawn()).rejects.toThrow(/already has a live worker/);
    expect(h.sessions.size).toBe(before);
  });

  it('cuts the joined worker from the lead\'s branch, in its own worktree, and keeps the first as lead', async () => {
    const { h, plan, sm, worker, onPlan } = await huddleTeam();
    const joined = await callMcpTool({ service: h.service } as McpToolDispatcherDeps, 'factory_spawn',
      { planId: plan.humanId, roleId: 'worker', cliTypeId: 'claude-code', joinHuddle: true }, { sessionId: sm.sessionId }) as typeof worker;

    expect(joined.worktree).toMatchObject({ branch: `${worker.worktree!.branch}-h2`, baseBranch: worker.worktree!.branch });
    expect(joined.worktree!.path).not.toBe(worker.worktree!.path);
    expect(sh(joined.worktree!.path, 'rev-parse', 'HEAD')).toBe(sh(worker.worktree!.path, 'rev-parse', 'HEAD'));
    expect(onPlan().lead?.id).toBe(worker.sessionId);
    expect(onPlan().members.map(s => s.id)).toEqual([worker.sessionId, joined.sessionId]);
    // Lost over a restart, it would look like an ordinary worker and could land.
    expect(serializeSession(h.sessions.get(joined.sessionId) as never).factoryLeadBranch).toBe(worker.worktree!.branch);
    expect(h.sessions.get(joined.sessionId)!.name).not.toBe(h.sessions.get(worker.sessionId)!.name);
  });

  it('takes three workers per plan, inside the factory\'s own worker limit', async () => {
    const { h, factory, join } = await huddleTeam();
    h.factories.update(factory.id, { maxWorkers: 1 });
    await expect(join()).rejects.toThrow(/already runs 1 of 1 workers/);
    h.factories.update(factory.id, { maxWorkers: 8 });
    await join();
    expect((await join()).worktree!.branch).toMatch(/-h3$/);
    await expect(join()).rejects.toThrow(/3 of 3 workers/);
  });

  it('refuses to join a plan nobody works on, and a UAT round started as a join', async () => {
    const { h, sm, spawn } = await huddleTeam();
    const idle = h.planManager.create(h.workDir, 'Nobody here', 'x');
    await expect(h.service.factorySpawn(sm.sessionId, { planId: idle.humanId!, roleId: 'worker', cliTypeId: 'claude-code', joinHuddle: true })).rejects.toThrow(/no live worker to join/);
    await expect(spawn({ joinHuddle: true, uatRound: true })).rejects.toThrow(/not both/);
  });

  it('picks up the commits of a joined worker that crashed', async () => {
    const { h, join } = await huddleTeam();
    const first = await join();
    commit(first.worktree!.path, 'probe.txt', 'probe\n');
    h.sessionManager.removeSession(first.sessionId, { force: true });
    await h.service.factorySwept();
    const again = await join();
    expect(again.worktree!.branch).toBe(first.worktree!.branch);
    expect(existsSync(`${again.worktree!.path}/probe.txt`)).toBe(true);
  });
});

describe('finishing a huddle', () => {
  it('keeps a joined worker\'s new file, alive or crashed, and drops only ignored ones', async () => {
    const { h, sm, join } = await huddleTeam();
    const joined = await join();
    const dir = joined.worktree!.path;
    const cleanup = () => h.service.factoryCleanup(sm.sessionId, joined.sessionId);
    writeFileSync(joinPath(h.workDir, '.git', 'info', 'exclude'), '*.log\n');
    writeFileSync(joinPath(dir, 'run.log'), 'x');
    writeFileSync(joinPath(dir, 'repro.js'), 'boom()\n');

    await expect(cleanup()).rejects.toThrow(/repro\.js/);
    expect(h.sessions.has(joined.sessionId)).toBe(true);

    const entry = { ...h.sessions.get(joined.sessionId)!, sessionId: joined.sessionId, closedAt: 1 };
    h.service.setRecycleBinService({ list: () => [entry] as never, peek: () => null }, 'p1', async () => null);
    h.sessionManager.removeSession(joined.sessionId, { force: true });
    await h.service.factorySwept();
    await expect(cleanup()).rejects.toThrow(/repro\.js/);
    expect(existsSync(joinPath(dir, 'repro.js'))).toBe(true);

    rmSync(joinPath(dir, 'repro.js'));
    expect((await cleanup()).ok).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  it('moves a joined worktree git no longer lists to the quarantine instead of deleting it unchecked', async () => {
    const { h, sm, join } = await huddleTeam();
    const joined = await join();
    const dir = joined.worktree!.path;
    writeFileSync(joinPath(dir, 'repro.js'), 'boom()');
    rmSync(joinPath(h.workDir, '.git', 'worktrees', basename(dir)), { recursive: true, force: true });
    const result = await h.service.factoryCleanup(sm.sessionId, joined.sessionId);
    expect(result.steps.filter(step => !step.ok)).toEqual([]);
    const [kept] = readdirSync(quarantineRoot(h.workDir));
    expect(existsSync(joinPath(quarantineRoot(h.workDir), kept, 'repro.js'))).toBe(true);
  });

  it('keeps a file the worker writes while it is being closed', async () => {
    const { h, sm, join } = await huddleTeam();
    const joined = await join();
    const late = joinPath(joined.worktree!.path, 'late.js');
    h.sessionManager.once('session:removed', () => writeFileSync(late, 'x'));
    const result = await h.service.factoryCleanup(sm.sessionId, joined.sessionId);
    expect(result.ok).toBe(false);
    expect(result.steps.find(step => step.step === 'remove worktree')?.detail).toContain('late.js');
    expect(existsSync(late)).toBe(true);
    expect(await branchExists(h.workDir, joined.worktree!.branch)).toBe(true);
  });

  it('finds a joined worker\'s commits after the plan was renamed', async () => {
    const { h, plan, sm, worker, merge, join } = await huddleTeam();
    h.planManager.update(plan.id, { title: 'Something else' });
    const joined = await join();
    expect(joined.worktree!.branch).toBe(`${worker.worktree!.branch}-h2`);
    commit(joined.worktree!.path, 'probe.txt', 'probe\n');
    h.sessionManager.removeSession(joined.sessionId, { force: true });
    await expect(merge(sm.sessionId, worker.sessionId)).rejects.toThrow(joined.worktree!.branch);
  });

  it('closes a joined worker without commits, leaving the plan open and the lead at work', async () => {
    const { h, plan, sm, worker, merge, join, onPlan } = await huddleTeam();
    const joined = await join();
    await expect(merge(sm.sessionId, joined.sessionId)).rejects.toThrow(/only the lead's branch lands.*factory_cleanup/);
    expect(() => h.service.completePlan(plan.id, 'I found the cause', joined.sessionId)).toThrow(/joined a huddle/);
    expect(() => h.sessionManager.removeSession(joined.sessionId)).toThrow(/factory_cleanup/);

    const result = await h.service.factoryCleanup(sm.sessionId, joined.sessionId);

    expect(result.steps.filter(step => !step.ok)).toEqual([]);
    expect(h.sessions.has(joined.sessionId)).toBe(false);
    expect(existsSync(joined.worktree!.path)).toBe(false);
    expect(await branchExists(h.workDir, joined.worktree!.branch)).toBe(false);
    expect(h.planManager.getItem(plan.id)?.status).toBe('coding');
    expect(existsSync(worker.worktree!.path)).toBe(true);
    expect(onPlan().lead?.id).toBe(worker.sessionId);
  });

  it('never loses a joined worker\'s work: nothing closes it, and the lead cannot land without it', async () => {
    const { h, plan, sm, worker, merge, join } = await huddleTeam();
    const joined = await join();
    const dir = joined.worktree!.path;
    writeFileSync(joinPath(dir, 'a.txt'), 'not committed yet\n');
    await expect(h.service.factoryCleanup(sm.sessionId, joined.sessionId)).rejects.toThrow(/uncommitted changes/);
    commit(dir, 'a.txt', 'committed\n');
    await expect(h.service.factoryCleanup(sm.sessionId, joined.sessionId)).rejects.toThrow(/has commits/);
    await expect(merge(sm.sessionId, joined.sessionId)).rejects.toThrow(/may not land commits/);

    const tip = sh(h.workDir, 'rev-parse', 'main');
    await expect(merge(sm.sessionId, worker.sessionId)).rejects.toThrow(h.sessions.get(joined.sessionId)!.name);
    // The worker is gone, its commits are not.
    h.sessionManager.removeSession(joined.sessionId, { force: true });
    await expect(merge(sm.sessionId, worker.sessionId)).rejects.toThrow(joined.worktree!.branch);

    expect(sh(h.workDir, 'rev-parse', 'main')).toBe(tip);
    expect(h.sessions.get(worker.sessionId)!.frozen).toBeFalsy();
    expect(h.planManager.getItem(plan.id)?.status).toBe('coding');
    expect(sh(dir, 'show', 'HEAD:a.txt')).toBe('committed');
  });

  it('lands the lead past a joined worker with no commits, which can still be cleaned up after it crashed', async () => {
    const { h, plan, sm, worker, merge, join } = await huddleTeam();
    const joined = await join();
    const landed = await merge(sm.sessionId, worker.sessionId);
    expect(landed.steps.find(step => step.step === 'huddle')?.detail).toContain(joined.sessionId);
    expect(h.planManager.getItem(plan.id)?.status).toBe('done');
    // The lead landed as a squash and its branch is gone: no ancestry proves the joined branch empty any more.
    expect(await branchExists(h.workDir, worker.worktree!.branch)).toBe(false);
    const entry = { ...h.sessions.get(joined.sessionId)!, sessionId: joined.sessionId, closedAt: 1 };
    h.service.setRecycleBinService({ list: () => [entry] as never, peek: () => null }, 'p1', async () => null);
    h.sessionManager.removeSession(joined.sessionId, { force: true });
    const closed = await h.service.factoryCleanup(sm.sessionId, joined.sessionId);
    expect(closed.steps.filter(step => !step.ok)).toEqual([]);
    expect(existsSync(joined.worktree!.path)).toBe(false);
    expect(await branchExists(h.workDir, joined.worktree!.branch)).toBe(false);
  });

  it('syncs a joined worker with the lead\'s branch, after which it still counts as empty', async () => {
    const { h, sm, worker, join } = await huddleTeam();
    const joined = await join();
    commit(worker.worktree!.path, 'more.txt', 'more\n');
    expect(await h.service.factorySync(joined.sessionId)).toMatchObject({ outcome: 'fast-forward', from: worker.worktree!.branch });
    expect(existsSync(joinPath(joined.worktree!.path, 'more.txt'))).toBe(true);
    expect((await h.service.factoryCleanup(sm.sessionId, joined.sessionId)).ok).toBe(true);
  });
});
