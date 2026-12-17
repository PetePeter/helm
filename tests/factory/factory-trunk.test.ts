/** The trunk model over real git: workers are cut from the target branch and their sequence manager lands them back on it. */
import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { sh, trunkTeam } from './factory-harness.js';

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
