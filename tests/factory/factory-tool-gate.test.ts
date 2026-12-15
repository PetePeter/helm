/** Every MCP tool that names a session meets the seal; a role holder's surface is a deny-list. Probes that got through before are refused here. */
import { describe, expect, it, vi } from 'vitest';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { assertFactoryToolAllowed } from '../../src/mcp/factory-tool-gate.js';
import { makeFactoryHarness } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 });

function setup() {
  const h = makeFactoryHarness();
  const factory = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main' });
  const add = (id: string, extra: Record<string, unknown> = {}) => { h.sessions.set(id, { id, name: id, cliType: 'claude-code', ...extra }); };
  add('fm', { factoryId: factory.id, factoryRoleId: 'factory-manager' });
  add('sm', { factoryId: factory.id, factoryRoleId: 'sequence-manager' });
  add('worker', { factoryId: factory.id, factoryRoleId: 'worker' });
  add('attached', { factoryId: factory.id });
  add('outsider');
  add('outsider2');
  const deps: McpToolDispatcherDeps = { service: h.service, setPlanStateWithValidation: () => ({}), completePlanWithValidation: () => ({}) };
  const call = (tool: string, args: Record<string, unknown>, sessionId?: string) => callMcpTool(deps, tool, args, sessionId ? { sessionId } : {});
  const gate = (tool: string, args: Record<string, unknown>, sessionId?: string) => assertFactoryToolAllowed(h.service, tool, args, sessionId ? { sessionId } : {});
  return { h, factory, add, call, gate };
}

/** Each takes a session reference; none was behind the seal. */
const REF_TOOLS: Array<[string, (sessionId: string) => Record<string, unknown>]> = [
  ['session_mission_set', id => ({ sessionId: id, text: 'new mission' })],
  ['session_plan_claim', id => ({ sessionId: id, planId: 'P-1' })],
  ['session_export', id => ({ sessionId: id, path: 'x.md' })],
  ['session_set_frozen', id => ({ sessionId: id, frozen: true })],
  ['session_set_locked', id => ({ sessionId: id, locked: true })],
  ['session_close', id => ({ sessionId: id })],
  ['session_read_terminal', id => ({ sessionId: id })],
  ['session_get', id => ({ sessionId: id })],
  ['session_set_keep_warm', id => ({ sessionId: id, on: true })],
  ['notify_user', id => ({ sessionId: id, title: 't', content: 'c' })],
  ['flash_attention', id => ({ sessionId: id })],
  ['session_group_add', id => ({ sessionId: id, groupId: 'g' })],
];

describe('a tool that names a session meets the seal', () => {
  it.each(REF_TOOLS)('%s: an outsider cannot reach a factory member, nor a member an outsider', async (tool, args) => {
    const { call } = setup();
    for (const target of ['fm', 'sm', 'worker', 'attached']) {
      await expect(call(tool, args(target), 'outsider'), `${tool} outsider -> ${target}`).rejects.toThrow(/attach a session to factory|only message sessions inside it|only the factory manager/);
    }
    for (const caller of ['fm', 'sm', 'worker']) {
      await expect(call(tool, args('outsider'), caller), `${tool} ${caller} -> outsider`).rejects.toThrow(/only message sessions inside it/);
    }
  });

  it('keeps the other direction of the attached ad hoc rule: a worker does not reach an attached member', async () => {
    const { call } = setup();
    await expect(call('session_get', { sessionId: 'attached' }, 'worker')).rejects.toThrow(/attached/);
    await expect(call('session_close', { sessionId: 'worker' }, 'attached')).rejects.toThrow(/only the factory manager or a sequence manager/);
  });

  it('lets sessions of one factory, sessions outside any factory, and the user through the gate', () => {
    const { gate } = setup();
    for (const [tool, args] of REF_TOOLS.filter(([tool]) => !['session_mission_set', 'session_plan_claim'].includes(tool))) {
      expect(() => gate(tool, args('sm'), 'worker'), `${tool} worker -> sm`).not.toThrow();
      expect(() => gate(tool, args('outsider2'), 'outsider'), `${tool} outsider -> outsider2`).not.toThrow();
      expect(() => gate(tool, args('worker')), `${tool} user`).not.toThrow();
      expect(() => gate(tool, args('worker'), 'mobile:phone-1'), `${tool} phone`).not.toThrow();
    }
    // A call that names nobody acts on the caller itself.
    expect(() => gate('session_mission_set', { text: 'mine' }, 'worker')).not.toThrow();
    expect(() => gate('session_mission_set', { sessionId: 'worker', text: 'mine' }, 'worker')).not.toThrow();
  });

  it('keeps mission and plan claim to a role holder\'s own session, even inside its factory', () => {
    const { gate } = setup();
    for (const [caller, target] of [['fm', 'sm'], ['sm', 'worker'], ['worker', 'sm'], ['sm', 'fm']] as const) {
      expect(() => gate('session_mission_set', { sessionId: target, text: 'x' }, caller), `${caller} -> ${target}`).toThrow(/your own session only/);
      expect(() => gate('session_plan_claim', { sessionId: target, planId: 'P-1' }, caller), `${caller} -> ${target}`).toThrow(/your own session only/);
    }
    // An ad hoc session outside a factory is not a role holder.
    expect(() => gate('session_mission_set', { sessionId: 'outsider2', text: 'x' }, 'outsider')).not.toThrow();
  });
});

describe('a role holder\'s MCP surface', () => {
  const denied = [
    'mobile_pair_start', 'mobile_pair_confirm', 'mobile_device_list', 'mobile_device_allow', 'helm_restart',
    'project_create', 'project_rename', 'project_delete', 'project_dir_add', 'project_dir_remove',
    'skill_create', 'skill_update', 'skill_delete', 'peer_list', 'peer_tools', 'peer_call', 'peer_attach', 'peer_spawn',
    'recycle_bin_restore', 'scheduler_delete', 'scheduler_cancel', 'mqtt_rule_delete', 'session_group_close',
  ];
  it.each(denied)('refuses %s to every factory role', (tool) => {
    const { gate } = setup();
    for (const caller of ['fm', 'sm', 'worker']) {
      expect(() => gate(tool, {}, caller), `${caller} ${tool}`).toThrow(/not available under the factory role/);
    }
  });

  it('leaves those to the user, a phone, a session outside every factory and an attached ad hoc session (they are not role holders)', () => {
    const { gate } = setup();
    for (const tool of ['peer_list', 'project_create', 'skill_update', 'recycle_bin_restore']) {
      for (const caller of [undefined, 'outsider', 'attached', 'mobile:phone-1']) {
        expect(() => gate(tool, {}, caller), `${caller} ${tool}`).not.toThrow();
      }
    }
  });

  it('still lets a role holder do its job: plans, artifacts, chat, factory tools, scheduling itself', () => {
    const { gate } = setup();
    for (const tool of ['plan_get', 'plan_complete', 'artifact_create', 'chat_send', 'factory_spawn', 'factory_merge', 'scheduler_create', 'mqtt_rule_create', 'memory_search', 'session_send_text']) {
      expect(() => gate(tool, {}, 'sm'), tool).not.toThrow();
    }
  });
});
