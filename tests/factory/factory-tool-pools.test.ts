import { describe, expect, it } from 'vitest';
import { team } from './factory-harness.js';
import { pickPoolTool } from '../../src/session/factory-tool-pools.js';

describe('pickPoolTool', () => {
  const pool = [{ cliType: 'a', max: 1 }, { cliType: 'b', max: 2 }, { cliType: 'parked', max: 0 }];
  it('takes the requested tool while it has room, else the first with room, and refuses when all are full', () => {
    expect(pickPoolTool('worker', pool, new Map(), 'b')).toBe('b');
    expect(pickPoolTool('worker', pool, new Map([['b', 2]]), 'b')).toBe('a');
    expect(pickPoolTool('worker', pool, new Map([['a', 1]]), 'parked')).toBe('b');
    expect(() => pickPoolTool('worker', pool, new Map([['a', 1], ['b', 2]]))).toThrow(/Every worker tool is at its cap \(a 1\/1, b 2\/2, parked 0\/0\)/);
  });
});

// The user sets, per factory and per role, which tools members run and how many at once.
describe('factory tool pools', { timeout: 30_000 }, () => {
  it('spawns workers from the pool by cap, over the requested tool, and refuses when the pool is full', async () => {
    const { h, factory, sm } = await team();
    h.factories.update(factory.id, { toolPools: { worker: [{ cliType: 'codex', max: 1 }] } });
    const running = h.sessionManager.getAllSessions().filter(s => s.factoryId === factory.id && s.factoryRoleId === 'worker' && s.cliType === 'codex').length;
    expect(running).toBe(0);
    const a = h.planManager.create(h.workDir, 'A', 'do it');
    const w1 = await h.service.factorySpawn(sm.sessionId, { planId: a.humanId!, roleId: 'worker', cliTypeId: 'claude-code' });
    expect(h.sessionManager.getSession(w1.sessionId)?.cliType).toBe('codex');
    const b = h.planManager.create(h.workDir, 'B', 'do it');
    await expect(h.service.factorySpawn(sm.sessionId, { planId: b.humanId!, roleId: 'worker' })).rejects.toThrow(/Every worker tool is at its cap/);
  });

  it('needs a cliTypeId for a role with no pool', async () => {
    const { h, sm } = await team();
    const plan = h.planManager.create(h.workDir, 'C', 'do it');
    await expect(h.service.factorySpawn(sm.sessionId, { planId: plan.humanId!, roleId: 'worker' })).rejects.toThrow(/no tool pool for the worker role/);
  });

  it('stores only valid rows, keeps pools across unrelated edits, clears with an empty map, and persists', async () => {
    const { h, factory } = await team();
    h.factories.update(factory.id, { toolPools: { worker: [{ cliType: 'codex', max: 2 }, { cliType: '', max: 1 }, { cliType: 'x', max: -1 }], reviewer: [] } });
    expect(h.factories.get(factory.id)?.toolPools).toEqual({ worker: [{ cliType: 'codex', max: 2 }] });
    expect(h.savedFactories.at(-1)?.find(f => f.id === factory.id)?.toolPools).toEqual({ worker: [{ cliType: 'codex', max: 2 }] });
    h.factories.update(factory.id, { name: 'Renamed' });
    expect(h.factories.get(factory.id)?.toolPools).toEqual({ worker: [{ cliType: 'codex', max: 2 }] });
    h.factories.update(factory.id, { toolPools: {} });
    expect(h.factories.get(factory.id)?.toolPools).toBeUndefined();
  });

  it('keeps each tool\'s when-to-use prompt (trimmed, blank dropped) and persists it for the spawner to read', async () => {
    const { h, factory } = await team();
    h.factories.update(factory.id, { toolPools: { worker: [{ cliType: 'codex', max: 2, prompt: '  UI and CSS work  ' }, { cliType: 'claude-code', max: 1, prompt: '   ' }] } });
    const expected = { worker: [{ cliType: 'codex', max: 2, prompt: 'UI and CSS work' }, { cliType: 'claude-code', max: 1 }] };
    expect(h.factories.get(factory.id)?.toolPools).toEqual(expected);
    expect(h.savedFactories.at(-1)?.find(f => f.id === factory.id)?.toolPools).toEqual(expected);
  });
});
