/** factory_push (S6) and the merge log's conflict entries (S7), against real temp git repositories. */
import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HARD_DENY_TOOLS } from '../../src/mcp/peer/inbound-call-gate.js';
import { commit, sh, team } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 });

/** A team whose target branch tracks a bare remote; `ahead` lands a commit on the remote from another clone first. */
async function remoteTeam(ahead?: { file: string; content: string }) {
  const t = await team({ pushToRemote: true });
  const remote = join(t.h.workDir, '..', 'remote.git');
  mkdirSync(remote);
  sh(remote, 'init', '-q', '--bare', '-b', 'main');
  sh(t.h.workDir, 'remote', 'add', 'origin', remote);
  sh(t.h.workDir, 'push', '-q', '-u', 'origin', 'main');
  if (ahead) {
    const other = join(t.h.workDir, '..', 'other');
    sh(join(t.h.workDir, '..'), 'clone', '-q', remote, other);
    sh(other, 'config', 'user.email', 'o@x'); sh(other, 'config', 'user.name', 'o');
    commit(other, ahead.file, ahead.content);
    sh(other, 'push', '-q', 'origin', 'main');
  }
  await t.merge(t.sm.sessionId, t.worker.sessionId);
  const push = (caller: string) => t.h.service.factoryPush(caller);
  const lastMerge = () => t.h.factories.list()[0].merges!.at(-1)!;
  return { ...t, remote, push, lastMerge };
}

describe('factory_push: the factory manager retries a failed push', () => {
  it('merges the remote that moved ahead into the target, pushes, and flips the merge entry to pushed', async () => {
    const t = await remoteTeam({ file: 'news.txt', content: 'from elsewhere\n' });
    const landed = await t.merge(t.fm.id, t.sm.sessionId);
    expect(landed.steps.find(s => s.step === 'push')).toMatchObject({ ok: false, detail: expect.stringContaining('factory_push') });
    expect(t.lastMerge()).toMatchObject({ state: 'merged', push: 'failed' });
    const sha = t.lastMerge().sha;

    const result = await t.push(t.fm.id);
    expect(result.ok).toBe(true);
    expect(sh(t.remote, 'rev-parse', 'main')).toBe(sh(t.h.workDir, 'rev-parse', 'main'));
    expect(readFileSync(join(t.h.workDir, 'news.txt'), 'utf8')).toBe('from elsewhere\n');
    expect(existsSync(join(t.h.workDir, 'cart.txt'))).toBe(true);
    expect(t.h.factories.list()[0].merges).toHaveLength(2); // the SM's merge into main kept its entry: no new one
    expect(t.lastMerge()).toMatchObject({ state: 'merged', sha, push: 'ok' });
    expect(t.lastMerge()).not.toHaveProperty('error');
  });

  it('stops on a conflict with the remote: aborts, names the files, leaves the entry failed and the checkout clean', async () => {
    const t = await remoteTeam({ file: 'cart.txt', content: 'their cart\n' });
    await t.merge(t.fm.id, t.sm.sessionId);
    const head = sh(t.h.workDir, 'rev-parse', 'main');

    const result = await t.push(t.fm.id);
    expect(result).toMatchObject({ ok: false, conflicts: ['cart.txt'] });
    expect(result.steps.at(-1)!.detail).toContain('factory_ask');
    expect(sh(t.h.workDir, 'rev-parse', 'main')).toBe(head);
    expect(sh(t.h.workDir, 'status', '--porcelain', '--untracked-files=no')).toBe('');
    expect(t.lastMerge()).toMatchObject({ push: 'failed' });
  });

  it('is the factory manager\'s alone, refused while paused, and never reachable from a peer', async () => {
    const t = await remoteTeam();
    await expect(t.push(t.sm.sessionId)).rejects.toThrow(/factory manager/);
    t.h.factories.setPaused(t.factory.id, true);
    await expect(t.push(t.fm.id)).rejects.toThrow(/paused by the user/);
    expect(HARD_DENY_TOOLS.has('factory_push')).toBe(true);
  });

  it('pushes any time, with no failed push, so progress on the target reaches the remote', async () => {
    const t = await remoteTeam();
    await t.merge(t.fm.id, t.sm.sessionId);
    expect(t.lastMerge()).toMatchObject({ push: 'ok' });
    commit(t.h.workDir, 'later.txt', 'saved\n');
    expect(sh(t.remote, 'rev-parse', 'main')).not.toBe(sh(t.h.workDir, 'rev-parse', 'main'));

    const result = await t.push(t.fm.id);
    expect(result.ok).toBe(true);
    expect(sh(t.remote, 'rev-parse', 'main')).toBe(sh(t.h.workDir, 'rev-parse', 'main'));
    expect(t.lastMerge()).toMatchObject({ push: 'ok' });
  });
});

describe('factory_merge: a conflict is recorded in the merge log', () => {
  it('records a conflict entry with the files and the SM\'s next step, and a later landing replaces it', async () => {
    const { h, fm, sm, worker, merge } = await team();
    await merge(sm.sessionId, worker.sessionId);
    commit(h.workDir, 'cart.txt', 'main moved\n');

    const result = await merge(fm.id, sm.sessionId);
    expect(result).toMatchObject({ ok: false, conflicts: ['cart.txt'] });
    expect(result.steps[0].detail).toMatch(/worker/);
    expect(sh(h.workDir, 'status', '--porcelain', '--untracked-files=no')).toBe('');
    expect(h.factories.list()[0].merges!.at(-1)).toEqual({
      state: 'conflict', from: sm.worktree!.branch, into: 'main', files: ['cart.txt'], at: expect.any(Number),
    });

    // The SM's fix: main merged into its branch with the conflict resolved.
    sh(sm.worktree!.path, 'merge', '-q', '-X', 'ours', '-m', 'resolve', 'main');
    expect((await merge(fm.id, sm.sessionId)).ok).toBe(true);
    const merges = h.factories.list()[0].merges!;
    expect(merges.some(m => m.state === 'conflict')).toBe(false);
    expect(merges.at(-1)).toMatchObject({ state: 'merged', from: sm.worktree!.branch, push: 'off' });
  });
});
