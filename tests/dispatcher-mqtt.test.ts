import { beforeEach, describe, expect, it } from 'vitest';
import { callMcpTool, type McpToolDispatcherDeps } from '../src/mcp/tools/dispatcher.js';
import { HARD_DENY_TOOLS } from '../src/mcp/peer/inbound-call-gate.js';
import { MqttTriggerManager } from '../src/session/mqtt-trigger-manager.js';
import type { HelmControlService } from '../src/mcp/helm-control-service.js';

/** Service surface backed by a real MqttTriggerManager (no broker connection needed). */
function harness() {
  const live = new Set(['caller-1', 'other']);
  const manager = new MqttTriggerManager({
    persist: () => {},
    deliver: async () => {},
    spawn: () => 'spawned',
    sessionExists: id => live.has(id),
    describeSession: id => (live.has(id) ? { cliType: 'claude', dirPath: 'x:\\work' } : null),
  });
  const service = {
    createMqttRule: (params: never) => manager.createRule(params),
    updateMqttRule: (id: string, params: never) => manager.updateRule(id, params),
    getMqttRule: (id: string) => manager.getRule(id),
    listMqttRules: (sessionId?: string) => (sessionId ? manager.rulesForSession(sessionId) : manager.listRules()),
    deleteMqttRule: (id: string) => ({ ok: manager.deleteRule(id) }),
  };
  const deps: McpToolDispatcherDeps = {
    service: service as unknown as HelmControlService,
    setPlanStateWithValidation: () => ({}),
    completePlanWithValidation: () => ({}),
  };
  const call = (tool: string, args: Record<string, unknown>, sessionId = 'caller-1') => callMcpTool(deps, tool, args, { sessionId });
  return { manager, call };
}

describe('mqtt_rule_* MCP tools', () => {
  let h: ReturnType<typeof harness>;
  beforeEach(() => { h = harness(); });

  it('onClose:"respawn" for the caller stores a bound reuse spawn of the caller', async () => {
    const rule = await h.call('mqtt_rule_create', { name: 'r', topic: 't', prompt: 'p', targetSession: 'caller', onClose: 'respawn' }) as { target: unknown };
    expect(rule.target).toEqual({ kind: 'spawn', cliType: 'claude', dirPath: 'x:\\work', reuse: true, ownSessionId: 'caller-1' });
  });

  it('rejects onClose without a session target, and unknown onClose values', async () => {
    await expect(h.call('mqtt_rule_create', { name: 'r', topic: 't', prompt: 'p', cliType: 'claude', dirPath: 'x:\\w', onClose: 'respawn' })).rejects.toThrow(/onClose/);
    await expect(h.call('mqtt_rule_create', { name: 'r', topic: 't', prompt: 'p', sessionId: 'other', onClose: 'later' })).rejects.toThrow(/onClose/);
  });

  it('mqtt_rule_update patches only given fields and keeps the bound session', async () => {
    const rule = await h.call('mqtt_rule_create', { name: 'r', topic: 't', prompt: 'p', sessionId: 'other', onClose: 'respawn' }) as { id: string };
    const updated = await h.call('mqtt_rule_update', { id: rule.id, prompt: 'q', enabled: false });
    expect(updated).toMatchObject({ name: 'r', topic: 't', prompt: 'q', enabled: false, target: { ownSessionId: 'other' } });

    const retargeted = await h.call('mqtt_rule_update', { id: rule.id, targetSession: 'caller' });
    expect(retargeted).toMatchObject({ target: { kind: 'session', sessionId: 'caller-1' } });
  });

  it('mqtt_rule_get returns a rule and fails clearly for an unknown id', async () => {
    const rule = await h.call('mqtt_rule_create', { name: 'r', topic: 't', prompt: 'p', sessionId: 'other' }) as { id: string };
    await expect(h.call('mqtt_rule_get', { id: rule.id })).resolves.toMatchObject({ id: rule.id, name: 'r' });
    await expect(h.call('mqtt_rule_get', { id: 'nope' })).rejects.toThrow(/not found/);
  });

  it('mqtt_rule_list filters to the caller\'s direct and bound rules', async () => {
    const pinned = await h.call('mqtt_rule_create', { name: 'a', topic: 't', prompt: 'p', targetSession: 'caller' }) as { id: string };
    const bound = await h.call('mqtt_rule_create', { name: 'b', topic: 't', prompt: 'p', targetSession: 'caller', onClose: 'respawn' }) as { id: string };
    await h.call('mqtt_rule_create', { name: 'c', topic: 't', prompt: 'p', sessionId: 'other' });

    const mine = await h.call('mqtt_rule_list', { targetSession: 'caller' }) as Array<{ id: string }>;
    expect(mine.map(r => r.id)).toEqual([pinned.id, bound.id]);
    expect(await h.call('mqtt_rule_list', {})).toHaveLength(3);
  });

  it('keeps rule administration local-only; reads stay open', () => {
    for (const tool of ['mqtt_rule_create', 'mqtt_rule_update', 'mqtt_rule_delete']) expect(HARD_DENY_TOOLS.has(tool)).toBe(true);
    for (const tool of ['mqtt_rule_get', 'mqtt_rule_list', 'mqtt_discover']) expect(HARD_DENY_TOOLS.has(tool)).toBe(false);
  });
});
