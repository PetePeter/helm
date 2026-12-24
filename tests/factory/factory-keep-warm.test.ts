import { describe, expect, it } from 'vitest';
import { team } from './factory-harness.js';

const warm = (h: Awaited<ReturnType<typeof team>>['h'], id: string) => h.sessionManager.getSession(id)?.keepWarm === true;

// Each case builds a real git repo + worktrees (~2s alone); a parallel full run under load needs headroom.
describe('factory keep-warm toggles (P-2598)', { timeout: 30_000 }, () => {
  it('an unrelated factory update leaves a manual per-session choice alone', async () => {
    const { h, factory, worker } = await team();
    h.factories.update(factory.id, { keepWarmWorkers: true });
    h.sessionManager.updateSession(worker.sessionId, { keepWarm: undefined });
    h.factories.update(factory.id, { name: 'Renamed', keepWarmWorkers: true });
    expect(warm(h, worker.sessionId)).toBe(false);
  });
});
