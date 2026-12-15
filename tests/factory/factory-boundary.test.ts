/** The messaging boundary and ad hoc attachment, through the real control service. */
import { describe, expect, it, vi } from 'vitest';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { HARD_DENY_TOOLS } from '../../src/mcp/peer/inbound-call-gate.js';
import { makeFactoryHarness } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Real git repositories: slow under a loaded full-suite run.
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
  const deps: McpToolDispatcherDeps = { service: h.service, setPlanStateWithValidation: () => ({}), completePlanWithValidation: () => ({}) };
  const call = (tool: string, args: Record<string, unknown>, sessionId?: string) => callMcpTool(deps, tool, args, sessionId ? { sessionId } : {});
  return { h, factory, add, call };
}

describe('inbound boundary on every send path', () => {
  it('refuses an outsider on session_send_text and session_send_input, naming the way in', async () => {
    const { call } = setup();
    await expect(call('session_send_text', { sessionId: 'fm', text: 'hi' }, 'outsider')).rejects.toThrow(/attach a session to factory Alpha to talk to its factory manager/);
    await expect(call('session_send_input', { sessionId: 'worker', sequence: 'x' }, 'outsider')).rejects.toThrow(/attach a session to factory Alpha/);
  });

  it('refuses clear, compact and quick compact into a factory, and a member writing out', async () => {
    const { call } = setup();
    for (const tool of ['session_clear', 'session_compact', 'session_quick_compact']) {
      await expect(call(tool, { sessionId: 'sm' }, 'outsider'), tool).rejects.toThrow(/attach a session to factory/);
    }
    await expect(call('session_send_text', { sessionId: 'outsider', text: 'hi' }, 'worker')).rejects.toThrow(/only message sessions inside it/);
  });

  it('refuses another session\'s draft and a Mess poke across the boundary, but not a draft of its own', async () => {
    const { call, h } = setup();
    await expect(call('session_draft_get', { sessionId: 'fm' }, 'outsider')).rejects.toThrow(/attach a session to factory/);
    await expect(call('session_draft_set', { sessionId: 'fm', text: 'x', revision: 0 }, 'outsider')).rejects.toThrow(/attach a session to factory/);
    expect(() => h.service.postMess('outsider', 'hello', 'fm')).toThrow(/attach a session to factory/);
    expect(() => h.service.postMess('worker', 'hello', 'outsider')).toThrow(/only message sessions inside it/);
  });

  it('lets an attached ad hoc session reach only the managers', async () => {
    const { h, call } = setup();
    expect(() => h.service.assertMayDeliver('attached', 'fm')).not.toThrow();
    expect(() => h.service.assertMayDeliver('attached', 'sm')).not.toThrow();
    await expect(call('session_send_text', { sessionId: 'worker', text: 'hi' }, 'attached')).rejects.toThrow(/only the factory manager or a sequence manager/);
  });

  it('never restricts the user: no sender, a phone, or a name that is no session of ours is the user... except a peer', () => {
    const { h } = setup();
    expect(() => h.service.assertMayDeliver(undefined, 'fm')).not.toThrow();
    expect(() => h.service.assertMayDeliver('mobile:phone-1', 'worker')).not.toThrow();
    expect(() => h.service.assertMayDeliver('peer:laptop', 'worker')).toThrow(/attach a session/);
  });

  it('leaves everything outside a factory untouched', () => {
    const { h, add } = setup();
    add('other');
    expect(() => h.service.assertMayDeliver('outsider', 'other')).not.toThrow();
  });
});

describe('attaching an ad hoc session', () => {
  it('lets the user attach one (no caller session), setting only factoryId', async () => {
    const { h, factory, add } = setup();
    add('plain');
    h.service.factoryAttach(undefined, 'plain', factory.id);
    expect(h.sessions.get('plain')).toMatchObject({ factoryId: factory.id });
    expect(h.sessions.get('plain')?.factoryRoleId).toBeUndefined();
    expect(h.sessions.get('plain')).not.toHaveProperty('hidden');
  });

  it('lets a manager of that factory attach, but never self-attach or attach by an outsider', async () => {
    const { h, factory, add, call } = setup();
    add('plain');
    await expect(call('factory_attach', { sessionId: 'plain', factoryId: factory.id }, 'plain')).rejects.toThrow(/Only the user, or a manager/);
    await expect(call('factory_attach', { sessionId: 'plain', factoryId: factory.id }, 'worker')).rejects.toThrow(/Only the user, or a manager/);
    await call('factory_attach', { sessionId: 'plain', factoryId: factory.id }, 'sm');
    expect(h.sessions.get('plain')?.factoryId).toBe(factory.id);
    expect(HARD_DENY_TOOLS.has('factory_attach')).toBe(true);
  });

  it('refuses a role session or a session already in a factory', () => {
    const { h, factory } = setup();
    expect(() => h.service.factoryAttach(undefined, 'worker', factory.id)).toThrow(/already belongs/);
    h.sessions.set('rev', { id: 'rev', name: 'rev', cliType: 'claude-code', factoryRoleId: 'reviewer' });
    expect(() => h.service.factoryAttach(undefined, 'rev', factory.id)).toThrow(/only an ad hoc session/);
  });

  it('cannot spawn factory roles, by factory_spawn or session_create', async () => {
    const { h, factory } = setup();
    await expect(h.service.factorySpawn('attached', { factoryId: factory.id, roleId: 'reviewer', cliTypeId: 'claude-code' })).rejects.toThrow(/cannot/);
    expect(() => h.service.spawnCli('claude-code', h.workDir, 'x', { creatorSessionId: 'attached', roleId: 'reviewer' })).toThrow(/cannot spawn factory roles/);
    expect(() => h.service.spawnCli('claude-code', h.workDir, 'x', { creatorSessionId: 'attached' })).not.toThrow();
  });
});
