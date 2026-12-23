/** The user's pause switch: no spawn, no merge, running workers untouched, persisted, user-only. */
import { describe, expect, it, vi } from 'vitest';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { HARD_DENY_TOOLS, InboundCallGate } from '../../src/mcp/peer/inbound-call-gate.js';
import { PeerRateLimiter } from '../../src/mcp/peer/rate-limiter.js';
import { PeerAuditLog } from '../../src/mcp/peer/peer-audit-log.js';
import { MobileGate, createDefaultMobileRateLimiter } from '../../src/mobile/mobile-gate.js';
import { MobileDeviceStore } from '../../src/mobile/mobile-device-store.js';
import { loadFactories, saveFactories } from '../../src/session/factory-persistence.js';
import { makeFactoryHarness, team, spawnSm } from './factory-harness.js';
import type { FactoryStatus } from '../../src/types/factory.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 });

const callAs = (h: ReturnType<typeof makeFactoryHarness>) => {
  const deps: McpToolDispatcherDeps = { service: h.service, setPlanStateWithValidation: () => ({}), completePlanWithValidation: () => ({}) };
  return (tool: string, args: Record<string, unknown>, sessionId?: string) => callMcpTool(deps, tool, args, sessionId ? { sessionId } : {});
};

describe('factory pause', () => {
  it('refuses spawn and merge with a reason while paused, leaves running workers alone, and resume lifts it', async () => {
    const { h, factory, fm, sm, worker, merge } = await team();
    const call = callAs(h);
    await call('factory_set_paused', { factoryId: factory.id, paused: true });

    await expect(spawnSm(h, fm.id, 'Other')).rejects.toThrow(/paused by the user/);
    await expect(merge(sm.sessionId, worker.sessionId)).rejects.toThrow(/paused by the user/);
    expect(h.sessions.has(worker.sessionId)).toBe(true);
    expect(h.ptyManager.kill).not.toHaveBeenCalled();
    expect(((await call('factory_status', {})) as FactoryStatus).factories[0].paused).toBe(true);

    await call('factory_set_paused', { factoryId: factory.id, paused: false });
    expect(h.factories.get(factory.id)).not.toHaveProperty('paused');
    expect((await merge(sm.sessionId, worker.sessionId)).ok).toBe(true);
  });

  it('survives a restart', async () => {
    const { h, factory } = await team();
    h.service.setFactoryPaused(undefined, factory.id, true);
    const file = `${h.workDir}.factories.yaml`;
    saveFactories(h.factories.list(), file);
    expect(loadFactories(file).find(f => f.id === factory.id)?.paused).toBe(true);
  });

  it('is the user\'s switch: refused for factory members, an attached ad hoc session included, and for peers', async () => {
    const { h, factory, fm, sm, worker } = await team();
    const call = callAs(h);
    for (const caller of [fm.id, sm.sessionId, worker.sessionId]) {
      await expect(call('factory_set_paused', { factoryId: factory.id, paused: true }, caller)).rejects.toThrow(/changed by the user/);
    }
    h.sessions.set('adhoc', { id: 'adhoc', name: 'adhoc', cliType: 'claude-code', factoryId: factory.id });
    await expect(call('factory_set_paused', { factoryId: factory.id, paused: true }, 'adhoc')).rejects.toThrow(/changed by the user/);
    expect(HARD_DENY_TOOLS.has('factory_set_paused')).toBe(true);
    expect(h.factories.get(factory.id)?.paused).toBeUndefined();
  });

  it('tells the factory manager on resume, so a refused spawn does not leave it idle', async () => {
    const { h, factory, fm } = await team();
    const call = callAs(h);
    await call('factory_set_paused', { factoryId: factory.id, paused: true });
    await call('factory_set_paused', { factoryId: factory.id, paused: false });
    await vi.waitFor(() => expect(h.delivered.filter(d => d.sessionId === fm.id && /resumed this factory/.test(d.text))).toHaveLength(1));
    await call('factory_set_paused', { factoryId: factory.id, paused: false }); // already running: no second notice
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(h.delivered.filter(d => /resumed this factory/.test(d.text))).toHaveLength(1);
  });

  it('a paired phone pauses and resumes through its gate; the summary follows and the manager hears of the resume once', async () => {
    const { h, factory, fm } = await team();
    const call = callAs(h);
    const store = new MobileDeviceStore();
    const phone = store.add({ machineId: 'phone-machine', name: 'Phone', pskRef: 'ref', allow: ['*'] });
    const gate = new MobileGate({
      deviceStore: store,
      rateLimiter: createDefaultMobileRateLimiter(),
      dispatch: (method, params, ctx) => call(method, params as Record<string, unknown>, ctx.sessionId),
    });
    const moved: string[] = [];
    h.factories.on('paused', (id: string) => moved.push(id));
    expect(h.service.factorySummary()[0].paused).toBe(false); // always sent: absent means an older desktop

    await gate.handle(phone.id, 'factory_set_paused', { factoryId: factory.id, paused: true });
    expect(((await gate.handle(phone.id, 'factory_summary', {})) as Array<{ paused: boolean }>)[0].paused).toBe(true);
    await gate.handle(phone.id, 'factory_set_paused', { factoryId: factory.id, paused: true }); // no change, no news
    expect(moved).toEqual([factory.id]);

    await gate.handle(phone.id, 'factory_set_paused', { factoryId: factory.id, paused: false });
    expect(moved).toEqual([factory.id, factory.id]);
    await vi.waitFor(() => expect(h.delivered.filter(d => d.sessionId === fm.id && /resumed this factory/.test(d.text))).toHaveLength(1));

    await expect(gate.handle(phone.id, 'factory_set_paused', { factoryId: 'gone', paused: true })).rejects.toThrow(/not found/i);
  });

  it('refuses a fleet peer, even one that is let in', async () => {
    const { h, factory } = await team();
    const call = callAs(h);
    const gate = new InboundCallGate({
      peerConfig: { isInboundAllowed: () => true },
      dispatch: (method, params, ctx) => call(method, params as Record<string, unknown>, ctx.sessionId),
      rateLimiter: new PeerRateLimiter({ capacity: 10, refillPerMs: 1 }),
      audit: new PeerAuditLog(() => {}),
    });
    await expect(gate.handle('peer-1', 'factory_set_paused', { factoryId: factory.id, paused: true })).rejects.toThrow('Tool not permitted');
    expect(h.factories.get(factory.id)?.paused).toBeUndefined();
  });
});
