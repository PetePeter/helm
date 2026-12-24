/** Change of lead: the lead goes, the next worker takes its branch over, nothing is lost. Against real temp git repositories. */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join as joinPath } from 'node:path';
import { branchExists, currentBranch } from '../../src/session/factory-git.js';
import { recordRemovedSession } from '../../src/session/recycle-bin-manager.js';
import { renderRolePrompt, resolveRoleContext, roleSourcesOf } from '../../src/session/hooks/role-context.js';
import { commit, huddleTeam, sh } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Real git repositories: slow under a loaded full-suite run.
vi.setConfig({ testTimeout: 180_000 });
beforeEach(() => { vi.stubEnv('HELM_INTERSESSION_VERIFY_DELAY_MS', '0'); });
afterEach(() => { vi.unstubAllEnvs(); });

type Team = Awaited<ReturnType<typeof huddleTeam>>;
const crash = (t: Team, id: string) => t.h.sessionManager.removeSession(id, { force: true });
const sync = (t: Team, id: string) => t.h.service.factorySync(id);
/** Everything sent to a session after the current change has run to its end. */
const told = async (t: Team, id: string) => {
  await new Promise(resolve => setTimeout(resolve, 50));
  return t.h.delivered.filter(message => message.sessionId === id).map(message => message.text).join('\n');
};
const rolePrompt = (t: Team, id: string) => renderRolePrompt(resolveRoleContext(t.h.sessions.get(id) as never, roleSourcesOf({
  roleManager: t.h.roles, factoryManager: t.h.factories, sessionManager: t.h.sessionManager as never, planManager: t.h.planManager,
}))!);

describe('change of lead', () => {
  it('gives the lead\'s branch to the next worker, and the plan still lands once with everybody\'s work', async () => {
    const t = await huddleTeam();
    const { h, plan, sm, worker, merge, join } = t;
    const lead = worker.worktree!;
    const [second, third] = [await join(), await join()];
    commit(third.worktree!.path, 'three.txt', 'three\n');
    await merge(sm.sessionId, third.sessionId);
    const fourth = await join();
    commit(second.worktree!.path, 'two.txt', 'two\n');
    const merged = sh(lead.path, 'rev-parse', 'HEAD');

    crash(t, worker.sessionId);
    await vi.waitFor(async () => expect(await told(t, second.sessionId)).toContain('you lead the plan now'), { timeout: 5_000 });
    await vi.waitFor(async () => expect(await told(t, sm.sessionId)).toContain('leads its huddle now'), { timeout: 5_000 });
    expect(await told(t, fourth.sessionId)).not.toContain('you lead the plan now');
    expect([second, fourth].map(w => rolePrompt(t, w.sessionId).includes('you lead next'))).toEqual([true, false]);
    await expect(join()).rejects.toThrow(/has not taken over/);
    // Only the first in line takes over; the other just syncs.
    expect((await sync(t, fourth.sessionId)).branch).toBe(fourth.worktree!.branch);

    expect(await sync(t, second.sessionId)).toMatchObject({ ok: true, branch: lead.branch });
    const dir = second.worktree!.path;
    expect(await currentBranch(dir)).toBe(lead.branch);
    expect(sh(dir, 'merge-base', '--is-ancestor', merged, 'HEAD')).toBe('');
    expect(sh(dir, 'status', '--porcelain')).toBe('');
    expect(existsSync(lead.path)).toBe(false);
    expect(await branchExists(h.workDir, second.worktree!.branch)).toBe(false);
    expect(rolePrompt(t, second.sessionId)).not.toContain('you lead next');

    // The other helper and a new one work with the new lead as they did with the old one.
    commit(fourth.worktree!.path, 'four.txt', 'four\n');
    await sync(t, fourth.sessionId);
    await merge(sm.sessionId, fourth.sessionId);
    const fifth = await join();
    await h.service.factoryCleanup(sm.sessionId, fifth.sessionId);

    const trunk = sh(h.workDir, 'rev-parse', 'main');
    await merge(sm.sessionId, second.sessionId);
    expect(sh(h.workDir, 'rev-list', '--count', `${trunk}..main`)).toBe('1');
    expect(['cart.txt', 'two.txt', 'three.txt', 'four.txt'].filter(file => !existsSync(joinPath(h.workDir, file)))).toEqual([]);
    expect(h.planManager.getItem(plan.id)?.status).toBe('done');
    expect(await branchExists(h.workDir, lead.branch)).toBe(false);
  });

  it('solves a conflict in the new lead\'s own worktree before the branch moves', async () => {
    const t = await huddleTeam();
    const next = await t.join();
    const [lead, dir] = [t.worker.worktree!, next.worktree!.path];
    commit(lead.path, 'a.txt', 'lead\n');
    commit(dir, 'a.txt', 'next\n');
    const tip = sh(lead.path, 'rev-parse', 'HEAD');
    crash(t, t.worker.sessionId);

    expect(await sync(t, next.sessionId)).toMatchObject({ ok: false, conflicts: ['a.txt'] });
    expect(sh(t.h.workDir, 'rev-parse', lead.branch)).toBe(tip);
    writeFileSync(joinPath(dir, 'a.txt'), 'both\n');
    await t.h.service.factoryCommit(next.sessionId, 'resolve');
    expect(await sync(t, next.sessionId)).toMatchObject({ ok: true, branch: lead.branch });
    expect(sh(t.h.workDir, 'show', `${lead.branch}:a.txt`)).toBe('both');
  });

  it('closes a lead on purpose only when another can take over, and leaves its uncommitted work alone', async () => {
    const t = await huddleTeam();
    const { h, sm, worker, join, merge } = t;
    const old = worker.worktree!.path;
    await expect(h.service.closeSession(worker.sessionId)).rejects.toThrow(/factory_merge/);
    const [next, other] = [await join(), await join()];
    commit(other.worktree!.path, 'other.txt', 'other\n');
    writeFileSync(joinPath(old, 'cart.txt'), 'half done\n');
    writeFileSync(joinPath(old, 'new.txt'), 'new\n');

    const recorded = h.sessions.get(worker.sessionId)!.workingDir;
    expect(await h.service.closeSession(worker.sessionId)).toMatchObject({
      ok: true, changeOfLead: { nextLead: { sessionId: next.sessionId }, worktree: recorded, uncommitted: ['cart.txt', 'new.txt'] },
    });
    await expect(merge(sm.sessionId, other.sessionId)).rejects.toThrow(/leads next/);
    const result = await sync(t, next.sessionId);
    expect(result.detail).toContain('cart.txt, new.txt');
    expect([readFileSync(joinPath(old, 'cart.txt'), 'utf8'), readFileSync(joinPath(old, 'new.txt'), 'utf8')]).toEqual(['half done\n', 'new\n']);
    expect(sh(h.workDir, 'show', `${worker.worktree!.branch}:cart.txt`)).toBe('cart');

    // The folder the old lead left is nobody's seat, and the new lead's crash hands over once more.
    await sync(t, other.sessionId);
    crash(t, next.sessionId);
    expect(await sync(t, other.sessionId)).toMatchObject({ branch: worker.worktree!.branch });
    expect(readFileSync(joinPath(old, 'cart.txt'), 'utf8')).toBe('half done\n');
  });

  it('does not clean up after a lead without commits while its branch and files are still needed', async () => {
    const t = await huddleTeam();
    const { h, sm, worker } = t;
    const { path: old, branch } = worker.worktree!;
    sh(old, 'reset', '--hard', 'main');
    const bin: Array<Record<string, unknown>> = [];
    h.sessionManager.on('session:removed', (event: never) => {
      recordRemovedSession(event, { append: entry => { bin.push({ closedAt: bin.length, ...entry }); return entry as never; } }, () => {});
    });
    h.service.setRecycleBinService({ list: () => bin, peek: () => undefined } as never, '1', (() => undefined) as never);
    const next = await t.join();
    writeFileSync(joinPath(old, 'new.txt'), 'new\n');
    const cleanup = () => h.service.factoryCleanup(sm.sessionId, worker.sessionId);
    const kept = async () => [readFileSync(joinPath(old, 'new.txt'), 'utf8'), await branchExists(h.workDir, branch)];

    await expect(cleanup()).rejects.toThrow(/leads next.*factory_sync/);
    expect(h.sessionManager.hasSession(worker.sessionId)).toBe(true);
    await h.service.closeSession(worker.sessionId);
    await expect(cleanup()).rejects.toThrow(/leads next.*factory_sync/);
    expect(await kept()).toEqual(['new\n', true]);

    // After the takeover the branch is the new lead's, still without a commit.
    await sync(t, next.sessionId);
    await expect(cleanup()).rejects.toThrow(/works on/);
    expect(await kept()).toEqual(['new\n', true]);
  });

  it('waits for a reviewer in the old lead\'s worktree', async () => {
    const t = await huddleTeam();
    const reviewer = await t.h.service.factorySpawn(t.sm.sessionId, { roleId: 'reviewer', cliTypeId: 'claude-code', reviewOf: t.worker.sessionId });
    const next = await t.join();
    crash(t, t.worker.sessionId);
    await expect(sync(t, next.sessionId)).rejects.toThrow(/still testing/);
    expect(await currentBranch(t.worker.worktree!.path)).toBe(t.worker.worktree!.branch);
    t.h.sessionManager.removeSession(reviewer.sessionId);
    expect(await sync(t, next.sessionId)).toMatchObject({ branch: t.worker.worktree!.branch });
  });

  it.each(['the old worktree let go', 'the branch moved', 'the new worktree switched'])('finishes a handover that was cut off after %s', async stop => {
    const t = await huddleTeam();
    const next = await t.join();
    const [lead, mine] = [t.worker.worktree!, next.worktree!];
    commit(mine.path, 'two.txt', 'two\n');
    crash(t, t.worker.sessionId);
    const [from, to] = [sh(lead.path, 'rev-parse', 'HEAD'), sh(mine.path, 'rev-parse', 'HEAD')];
    sh(lead.path, 'update-ref', '--no-deref', 'HEAD', from);
    if (stop !== 'the old worktree let go') sh(t.h.workDir, 'update-ref', `refs/heads/${lead.branch}`, to, from);
    if (stop === 'the new worktree switched') sh(mine.path, 'symbolic-ref', 'HEAD', `refs/heads/${lead.branch}`);

    expect(await sync(t, next.sessionId)).toMatchObject({ ok: true, branch: lead.branch, sha: to });
    expect(await currentBranch(mine.path)).toBe(lead.branch);
    expect(existsSync(lead.path)).toBe(false);
    expect(await branchExists(t.h.workDir, mine.branch)).toBe(false);
  });

  it('is no change of lead when the lead lands, or moves to another CLI', async () => {
    const t = await huddleTeam();
    const helper = await t.join();
    const { sessionId, ...row } = { sessionId: 'replacement', ...t.h.sessions.get(t.worker.sessionId)! };
    t.h.sessionManager.addSession({ ...row, id: sessionId });
    t.h.planManager.claimPlan(t.plan.id, sessionId);
    crash(t, t.worker.sessionId);
    expect(await told(t, helper.sessionId)).not.toContain('you lead the plan now');
    await t.merge(t.sm.sessionId, sessionId);
    expect(await told(t, helper.sessionId)).not.toContain('you lead the plan now');
  });

  it('puts a new worker in the folder the branch is in, when the last lead had taken over', async () => {
    const t = await huddleTeam();
    const next = await t.join();
    crash(t, t.worker.sessionId);
    await sync(t, next.sessionId);
    crash(t, next.sessionId);
    const fresh = await t.spawn();
    expect(fresh.worktree).toMatchObject({ branch: t.worker.worktree!.branch });
    expect(sh(fresh.worktree!.path, 'rev-parse', '--show-toplevel').toLowerCase()).toContain(next.worktree!.branch.toLowerCase());
    // It put the plan down but still sits there: no second worker beside it.
    t.h.planManager.releaseClaim(t.plan.id, fresh.sessionId);
    await expect(t.spawn()).rejects.toThrow(/already has a live worker/);
  });
});
