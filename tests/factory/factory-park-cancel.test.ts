/** A blocked worker is closed with its worktree kept for the next one; an unwanted one is dropped with everything it made. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { loadFactories, saveFactories } from '../../src/session/factory-persistence.js';
import { commit, huddleTeam, sh } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
// Real git and worktrees: slow when the whole suite runs beside it.
vi.setConfig({ testTimeout: 60_000 });
beforeEach(() => { vi.stubEnv('HELM_INTERSESSION_VERIFY_DELAY_MS', '0'); });
afterEach(() => { vi.unstubAllEnvs(); });

async function floor() {
  const t = await huddleTeam();
  const call = (sessionId: string, tool: string, args: Record<string, unknown>) =>
    callMcpTool({ service: t.h.service } as McpToolDispatcherDeps, tool, args, { sessionId }) as Promise<any>;
  const dir = t.worker.worktree!.path;
  const branch = t.worker.worktree!.branch;
  const branches = () => sh(t.h.workDir, 'branch', '--format=%(refname:short)').split('\n');
  const parked = () => t.h.service.factoryStatus({ factoryId: t.factory.id }).factories[0]!.parked;
  return { ...t, call, dir, branch, branches, parked, sm: t.sm.sessionId, w: t.worker.sessionId };
}

describe('factory_park', () => {
  it('closes the worker, keeps commits and uncommitted files, and the next worker goes on there', async () => {
    const { h, plan, sm, w, call, dir, branch, parked, spawn } = await floor();
    writeFileSync(join(dir, 'draft.txt'), 'half done');
    expect(await call(sm, 'factory_park', { sessionId: w, reason: 'Waits for the API key' })).toMatchObject({ ok: true, branch });
    await h.service.factorySwept();
    expect(h.sessions.has(w)).toBe(false);
    expect(h.planManager.getItem(plan.id)).toMatchObject({ status: 'blocked', stateInfo: 'Waits for the API key' });
    expect(parked()).toEqual([expect.objectContaining({ plan: plan.humanId, branch, reason: 'Waits for the API key' })]);

    // The branch it was left on counts, not the title of today.
    h.planManager.update(plan.id, { title: 'A new title' });
    const next = await spawn();
    expect(next.worktree).toMatchObject({ path: dir, branch });
    expect(readFileSync(join(dir, 'draft.txt'), 'utf8')).toBe('half done');
    expect(existsSync(join(dir, 'cart.txt'))).toBe(true);
    expect(h.planManager.claimedPlanFor(next.sessionId)).toMatchObject({ id: plan.id, status: 'coding' });
    expect(parked()).toBeUndefined();
  });

  it('survives a restart of Helm', async () => {
    const { h, factory, sm, w, call, parked } = await floor();
    await call(sm, 'factory_park', { sessionId: w, reason: 'x' });
    const file = join(h.workDir, '..', 'factories.yaml');
    saveFactories(h.factories.list(), file);
    expect(loadFactories(file).find(f => f.id === factory.id)!.parked).toEqual(parked());
  });

  it('refuses anyone but its manager, and a plan others still work on', async () => {
    const { h, fm, sm, w, call, join: joinHuddle } = await floor();
    await expect(call(fm.id, 'factory_park', { sessionId: w, reason: 'x' })).rejects.toThrow(/manager that spawned/);
    const helper = await joinHuddle();
    await expect(call(sm, 'factory_park', { sessionId: helper.sessionId, reason: 'x' })).rejects.toThrow(/joined a huddle/);
    await expect(call(sm, 'factory_park', { sessionId: w, reason: 'x' })).rejects.toThrow(/leads a huddle/);
    expect(h.sessions.has(w) && h.sessions.has(helper.sessionId)).toBe(true);
  });
});

describe('factory_cancel', () => {
  it('first only lists what would be lost, then deletes worker, worktree and branch', async () => {
    const { h, plan, sm, w, call, dir, branch, branches, spawn } = await floor();
    writeFileSync(join(dir, 'draft.txt'), 'x');
    const look = await call(sm, 'factory_cancel', { sessionId: w, reason: 'Wrong way' });
    expect(look).toMatchObject({ cancelled: false });
    expect(look.lost.join('\n')).toMatch(/edit cart\.txt[\s\S]*draft\.txt/);
    expect(h.sessions.has(w) && existsSync(dir) && branches().includes(branch)).toBe(true);

    expect(await call(sm, 'factory_cancel', { sessionId: w, reason: 'Wrong way', confirm: branch })).toMatchObject({ ok: true, cancelled: true });
    expect(h.sessions.has(w) || existsSync(dir) || branches().includes(branch)).toBe(false);
    expect(h.planManager.getItem(plan.id)).toMatchObject({ status: 'blocked', stateInfo: 'Cancelled: Wrong way' });

    const again = await spawn();
    expect(existsSync(join(again.worktree!.path, 'cart.txt'))).toBe(false);
    expect(h.planManager.claimedPlanFor(again.sessionId)?.status).toBe('coding');
  });

  it('lets the factory manager drop parked work', async () => {
    const { fm, sm, w, plan, call, dir, branch, branches, parked } = await floor();
    await call(sm, 'factory_park', { sessionId: w, reason: 'x' });
    await call(fm.id, 'factory_cancel', { planId: plan.humanId!, reason: 'Not needed', confirm: branch });
    expect(existsSync(dir) || branches().includes(branch)).toBe(false);
    expect(parked()).toBeUndefined();
  });

  it('drops one huddle worker alone, and everyone with the plan', async () => {
    const { h, sm, w, plan, call, branch, branches, join: joinHuddle } = await floor();
    const helper = await joinHuddle();
    commit(helper.worktree!.path, 'h.txt', 'h\n');
    await call(sm, 'factory_cancel', { sessionId: helper.sessionId, reason: 'x', confirm: helper.worktree!.branch });
    expect(h.sessions.has(helper.sessionId) || branches().includes(helper.worktree!.branch)).toBe(false);
    expect(h.sessions.has(w)).toBe(true);
    expect(h.planManager.getItem(plan.id)!.status).toBe('coding');

    const second = await joinHuddle();
    await call(sm, 'factory_cancel', { planId: plan.humanId!, reason: 'x', confirm: branch });
    expect(h.sessions.has(w) || h.sessions.has(second.sessionId)).toBe(false);
    expect(branches()).toEqual(['main']);
  });

  it('refuses a worker and a manager of another sequence', async () => {
    const { h, fm, w, plan, call, branch } = await floor();
    await expect(call(w, 'factory_cancel', { planId: plan.humanId!, reason: 'x', confirm: branch })).rejects.toThrow(/for a factory manager/);
    const { spawnSm } = await import('./factory-harness.js');
    const other = await spawnSm(h, fm.id, 'Other');
    await expect(call(other.sessionId, 'factory_cancel', { planId: plan.humanId!, reason: 'x', confirm: branch })).rejects.toThrow(/not yours/);
    expect(h.sessions.has(w)).toBe(true);
  });
});
