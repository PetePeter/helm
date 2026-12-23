/** UAT rounds: every uatEvery plans landed in a sequence, Helm holds the sequence until its round lands (the user's call). */
import { describe, expect, it, vi } from 'vitest';
import { commit, trunkTeam } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Real git repositories: slow under a loaded full-suite run.
vi.setConfig({ testTimeout: 60_000 });

async function uatTeam(uatEvery = 2) {
  const t = await trunkTeam();
  const { h, factory, plan, sm } = t;
  const sequenceId = h.sessions.get(sm.sessionId)!.factorySequenceId as string;
  h.planManager.assignSequence(plan.id, sequenceId);
  h.factories.update(factory.id, { uatEvery, uatPrompt: 'Launch with npm start and click Checkout.' });
  let n = 0;
  const newPlan = (title: string) => {
    const p = h.planManager.create(h.workDir, title, 'do it');
    h.planManager.assignSequence(p.id, sequenceId);
    return p;
  };
  const spawnWorker = (planHumanId: string, extra: Record<string, unknown> = {}) =>
    h.service.factorySpawn(sm.sessionId, { planId: planHumanId, roleId: 'worker', cliTypeId: 'claude-code', ...extra });
  const land = async (worker: { sessionId: string; worktree?: { path: string } }) => {
    commit(worker.worktree!.path, `f${++n}.txt`, `${n}\n`);
    const result = await t.merge(sm.sessionId, worker.sessionId);
    expect(result.ok).toBe(true);
  };
  return { ...t, sequenceId, newPlan, spawnWorker, land };
}

describe('factory UAT rounds', () => {
  // Two real Git merges plus branch/worktree checks take about 35-50 s on a busy machine.
  it('counts cadence-two landings through real Git and holds ordinary workers', { timeout: 120_000 }, async () => {
    const { h, factory, sm, worker, sequenceId, newPlan, spawnWorker, land } = await uatTeam();
    await land(worker);
    expect(h.factories.get(factory.id)?.uatRounds?.[sequenceId]).toEqual({ landed: 1 });

    await land(await spawnWorker(newPlan('Second').humanId!));
    const notice = h.delivered.filter(d => d.sessionId === sm.sessionId && /UAT round due/.test(d.text));
    expect(notice.length).toBeGreaterThan(0);
    expect(notice.every(d => d.text.includes('Launch with npm start and click Checkout.'))).toBe(true);

    const third = newPlan('Third');
    await expect(spawnWorker(third.humanId!)).rejects.toThrow(/due a UAT round: 2 plans/);
    expect(h.factories.get(factory.id)?.uatRounds?.[sequenceId]?.landed).toBe(2);
  });

  // Two real Git merges plus branch/worktree checks take about 35-50 s on a busy machine.
  it('lands a full real-Git UAT round, then reopens the sequence', { timeout: 120_000 }, async () => {
    const { h, factory, sm, worker, sequenceId, newPlan, spawnWorker, land } = await uatTeam(1);
    await land(worker);
    expect(h.factories.get(factory.id)?.uatRounds?.[sequenceId]).toEqual({ landed: 1 });

    const notice = h.delivered.filter(d => d.sessionId === sm.sessionId && /UAT round due/.test(d.text));
    expect(notice.length).toBeGreaterThan(0);
    expect(notice.every(d => d.text.includes('Launch with npm start and click Checkout.'))).toBe(true);

    const third = newPlan('Third');
    await expect(spawnWorker(third.humanId!)).rejects.toThrow(/due a UAT round: 1 plans/);

    const round = newPlan('UAT round: Checkout');
    const uatWorker = await spawnWorker(round.humanId!, { uatRound: true });
    expect(h.factories.get(factory.id)?.uatRounds?.[sequenceId]).toEqual({ landed: 1, planId: round.id });
    await land(uatWorker);
    expect(h.factories.get(factory.id)?.uatRounds?.[sequenceId]).toEqual({ landed: 0 });

    await expect(spawnWorker(third.humanId!)).resolves.toMatchObject({ planId: third.id });
  });

  it('reopens the sequence when the round plan is completed without a merge, and never gates with rounds off', async () => {
    const { h, factory, sequenceId, newPlan, spawnWorker } = await uatTeam();
    const round = newPlan('UAT round');
    h.factories.setUatRound(factory.id, sequenceId, { landed: 2 });
    await spawnWorker(round.humanId!, { uatRound: true });
    expect(h.factories.get(factory.id)?.uatRounds?.[sequenceId]).toEqual({ landed: 2, planId: round.id });
    h.planManager.completeItem(round.id, 'All checks passed, nothing to change.');
    await expect(spawnWorker(newPlan('Third').humanId!)).resolves.toBeDefined();

    h.factories.update(factory.id, { uatEvery: 0 });
    expect(h.factories.get(factory.id)?.uatEvery).toBe(0);
  });

  it('refuses uatRound off a sequence, and a cadence out of range', async () => {
    const { h, factory, spawnWorker } = await uatTeam();
    const loose = h.planManager.create(h.workDir, 'Loose', 'no sequence');
    await expect(spawnWorker(loose.humanId!, { uatRound: true })).rejects.toThrow(/plan in a sequence/);
    expect(() => h.factories.update(factory.id, { uatEvery: -1 })).toThrow(/uatEvery/);
  });

  it('lets the factory manager set its own UAT settings, and keeps tool prompts given over MCP', () => {
    return uatTeam().then(({ h, factory, fm }) => {
      h.service.updateFactory(fm.id, factory.id, { uatEvery: 7, uatPrompt: '  Check the cart.  ', toolPools: { worker: [{ cliType: 'codex', max: 1, prompt: ' UI work ' }] } });
      expect(h.factories.get(factory.id)).toMatchObject({ uatEvery: 7, uatPrompt: 'Check the cart.', toolPools: { worker: [{ cliType: 'codex', max: 1, prompt: 'UI work' }] } });
    });
  });
});
