/** A worker calls in an investigator: the user's pool allows it, it works in the worker's worktree, answers and goes. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { renderRoleStart, resolveRoleContext, roleSourcesOf } from '../../src/session/hooks/role-context.js';
import { huddleTeam, trunkTeam } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
// Real git and worktrees: slow when the whole suite runs beside it.
vi.setConfig({ testTimeout: 60_000 });
beforeEach(() => { vi.stubEnv('HELM_INTERSESSION_VERIFY_DELAY_MS', '0'); });
afterEach(() => { vi.unstubAllEnvs(); });

const ASK = { question: 'Why does the cart total drift?', tried: 'Rounding per line; still off by a cent.' };
const settled = () => new Promise(resolve => setTimeout(resolve, 20));

async function floor(max = 1, build: typeof trunkTeam = trunkTeam) {
  const t = await build();
  const { h, factory, worker } = t;
  if (max) h.factories.update(factory.id, { toolPools: { investigator: [{ cliType: 'codex', max }] } });
  const call = (sessionId: string, tool: string, args: Record<string, unknown>) =>
    callMcpTool({ service: h.service } as McpToolDispatcherDeps, tool, args, { sessionId }) as Promise<any>;
  const told = (id: string) => h.delivered.filter(d => d.sessionId === id).map(d => d.text).join('\n');
  return { ...t, call, told, w: worker.sessionId };
}

describe('factory_investigate', () => {
  it('starts the pool\'s tool in the worker\'s worktree although every worker slot is taken', async () => {
    const { h, factory, w, sm, call, told } = await floor();
    h.factories.update(factory.id, { maxWorkers: 1 });
    const { sessionId } = await call(w, 'factory_investigate', ASK);
    expect(h.sessions.get(sessionId)).toMatchObject({
      cliType: 'codex', factoryRoleId: 'investigator', workingDir: h.sessions.get(w)!.workingDir, createdBySessionId: w, reportsTo: w,
    });
    expect(h.sessions.get(sessionId)!.factoryBranch).toBeUndefined();
    await vi.waitFor(() => expect(told(sm.sessionId)).toContain('called an investigator'));
  });

  it('sends the answer to the worker and closes, leaving the worktree alone', async () => {
    const { h, w, worker, call, told } = await floor();
    const { sessionId } = await call(w, 'factory_investigate', ASK);
    await call(sessionId, 'factory_investigate_answer', { answer: 'Tax is rounded twice, cart.ts:12' });
    await settled();
    expect(told(w)).toContain('Tax is rounded twice, cart.ts:12');
    expect(told(w)).not.toContain('without an answer');
    expect(h.sessions.has(sessionId)).toBe(false);
    expect(h.sessions.has(w) && existsSync(worker.worktree!.path)).toBe(true);
  });

  it('stays when the worker could not be told, so the answer is not lost', async () => {
    const { h, w, call } = await floor();
    const { sessionId } = await call(w, 'factory_investigate', ASK);
    h.ptyManager.deliverText.mockRejectedValue(new Error('pipe closed'));
    await expect(call(sessionId, 'factory_investigate_answer', { answer: 'x' })).rejects.toThrow();
    await settled();
    expect(h.sessions.has(sessionId)).toBe(true);
  });

  it('joins the plan only for a huddle, behind the worker that leads it, and cannot complete it', async () => {
    const { h, w, plan, call } = await floor();
    const alone = await call(w, 'factory_investigate', ASK);
    expect(h.planManager.claimedPlanFor(alone.sessionId)).toBeNull();
    await call(w, 'session_close', { sessionId: alone.sessionId });
    const { sessionId } = await call(w, 'factory_investigate', { ...ASK, huddle: true });
    expect(h.planManager.getItem(plan.id)!.sessionClaims!.map(c => c.sessionId)).toEqual([w, sessionId]);
    expect(() => h.service.completePlan(plan.id, 'done', sessionId)).toThrow(/investigator/i);
  });

  it('refuses without the user\'s pool, a second one on the plan, a full pool, and callers it is not for', async () => {
    const none = await floor(0);
    await expect(none.call(none.w, 'factory_investigate', ASK)).rejects.toThrow(/only the user adds them/);

    const { h, w, sm, fm, plan, spawn, call } = await floor(1, huddleTeam as never) as any;
    const helper = await spawn({ joinHuddle: true });
    const { sessionId } = await call(w, 'factory_investigate', ASK);
    await expect(call(helper.sessionId, 'factory_investigate', ASK)).rejects.toThrow(/one at a time/);
    const other = h.planManager.create(h.workDir, 'Other', 'x');
    const second = await spawn({ planId: other.humanId });
    await expect(call(second.sessionId, 'factory_investigate', ASK)).rejects.toThrow(/at its cap/);
    await expect(call(sessionId, 'factory_investigate', ASK)).rejects.toThrow(/for a factory worker/);
    await expect(call(fm.id, 'factory_investigate', { ...ASK, worker: w })).rejects.toThrow(/not a worker you spawned/);
    await expect(call(sm.sessionId, 'factory_spawn', { roleId: 'investigator', cliTypeId: 'codex', planId: plan.humanId })).rejects.toThrow(/factory_investigate/);
  });

  it('helps a worker that has already marked its plan blocked', async () => {
    const { h, w, plan, call } = await floor();
    h.planManager.setState(plan.id, 'blocked', 'no idea why');
    expect(await call(w, 'factory_investigate', ASK)).toMatchObject({ plan: plan.humanId });
  });

  it('lets the worker\'s manager start one, which answers the worker', async () => {
    const { h, w, sm, call, told } = await floor();
    const { sessionId } = await call(sm.sessionId, 'factory_investigate', { ...ASK, worker: w });
    expect(h.sessions.get(sessionId)!.createdBySessionId).toBe(w);
    await vi.waitFor(() => expect(told(w)).toContain(ASK.question));
  });

  it('tells the worker when it closes without an answer, and never holds up a landing', async () => {
    const { h, w, sm, merge, call, told } = await floor();
    const first = await call(w, 'factory_investigate', ASK);
    h.sessionManager.removeSession(first.sessionId, { force: true });
    await vi.waitFor(() => expect(told(w)).toContain('without an answer'));
    const { sessionId } = await call(w, 'factory_investigate', ASK);
    expect(await merge(sm.sessionId, w)).toMatchObject({ ok: true, merged: true });
    expect(h.sessions.has(sessionId)).toBe(false);
  });

  it('does not let a factory manager list investigator tools for itself', async () => {
    const { h, factory, fm } = await floor(0);
    const pool = { toolPools: { investigator: [{ cliType: 'codex', max: 1 }] } };
    expect(() => h.service.updateFactory(fm.id, factory.id, pool)).toThrow(/Only the user/);
    expect(h.service.updateFactory(undefined, factory.id, pool).toolPools).toEqual(pool.toolPools);
  });

  it('tells a worker about it only where it can be used, also with an edited brief', async () => {
    const { h, factory, w } = await floor(0);
    h.roles.set({ id: 'worker', brief: 'Mine.' });
    const start = () => renderRoleStart(resolveRoleContext(h.sessions.get(w) as never, roleSourcesOf({
      roleManager: h.roles, factoryManager: h.factories, sessionManager: h.sessionManager as never, planManager: h.planManager,
    }))!);
    expect(start()).not.toContain('factory_investigate');
    h.factories.update(factory.id, { toolPools: { investigator: [{ cliType: 'codex', max: 1 }] } });
    expect(start()).toContain('factory_investigate');
  });
});
