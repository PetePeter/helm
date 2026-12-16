import { describe, expect, it } from 'vitest';
import { team } from './factory-harness.js';

const warm = (h: Awaited<ReturnType<typeof team>>['h'], id: string) => h.sessionManager.getSession(id)?.keepWarm === true;

// Each case builds a real git repo + worktrees (~2s alone); a parallel full run under load needs headroom.
describe('factory keep-warm toggles (P-2598)', { timeout: 30_000 }, () => {
  it('keeps managers warm by default, workers cold', async () => {
    const { h, fm, sm, worker } = await team();
    expect([fm.id, sm.sessionId, worker.sessionId].map(id => warm(h, id))).toEqual([true, true, false]);
  });

  it('applies by role at spawn: managers and workers each follow their own toggle', async () => {
    const { h, factory, fm, sm } = await team();
    h.factories.update(factory.id, { keepWarmWorkers: true });
    const plan = h.planManager.create(h.workDir, 'More', 'do it');
    const w2 = await h.service.factorySpawn(sm.sessionId, { planId: plan.humanId!, roleId: 'worker', cliTypeId: 'claude-code' });
    expect(warm(h, w2.sessionId)).toBe(true);
    h.factories.update(factory.id, { keepWarmWorkers: false, keepWarmManagers: true });
    const fm2 = h.service.spawnCli('claude-code', h.workDir, 'FM2', { roleId: 'factory-manager', factoryId: factory.id });
    expect(warm(h, fm2.id)).toBe(true);
    expect(warm(h, fm.id)).toBe(true);
  });

  it('a toggle change updates live members of that group only', async () => {
    const { h, factory, fm, sm, worker } = await team();
    h.factories.update(factory.id, { keepWarmManagers: true });
    expect([warm(h, fm.id), warm(h, sm.sessionId), warm(h, worker.sessionId)]).toEqual([true, true, false]);
    h.factories.update(factory.id, { keepWarmWorkers: true, keepWarmManagers: false });
    expect([warm(h, fm.id), warm(h, sm.sessionId), warm(h, worker.sessionId)]).toEqual([false, false, true]);
  });

  it('an unrelated factory update leaves a manual per-session choice alone', async () => {
    const { h, factory, worker } = await team();
    h.factories.update(factory.id, { keepWarmWorkers: true });
    h.sessionManager.updateSession(worker.sessionId, { keepWarm: undefined });
    h.factories.update(factory.id, { name: 'Renamed', keepWarmWorkers: true });
    expect(warm(h, worker.sessionId)).toBe(false);
  });

  it('persists the toggles', async () => {
    const { h, factory } = await team();
    h.factories.update(factory.id, { keepWarmManagers: true });
    expect(h.savedFactories.at(-1)?.find(f => f.id === factory.id)?.keepWarmManagers).toBe(true);
  });
});
