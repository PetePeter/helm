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
  it('lets an outsider message only the factory manager, naming the way in otherwise', async () => {
    const { call } = setup();
    await expect(call('session_send_text', { sessionId: 'sm', text: 'hi' }, 'outsider')).rejects.toThrow(/only its factory manager is reachable from outside factory Alpha/);
    await expect(call('session_send_input', { sessionId: 'worker', sequence: 'x' }, 'outsider')).rejects.toThrow(/only its factory manager is reachable/);
  });

  it('keeps the factory manager sealed against outside control: clear, close, rename', async () => {
    const { call, h } = setup();
    for (const [tool, args] of [
      ['session_clear', { sessionId: 'fm' }],
      ['session_compact', { sessionId: 'fm' }],
      ['session_close', { sessionId: 'fm' }],
      ['session_rename', { sessionId: 'fm', name: 'x' }],
    ] as const) {
      await expect(call(tool, args, 'outsider'), tool).rejects.toThrow(/only its factory manager is reachable/);
    }
    expect(() => h.service.assertMayDeliver('fm', 'outsider')).toThrow(/only message sessions inside it/);
  });

  it('delivers raw characters through the dispatcher on permitted message routes only', async () => {
    const { call, h, add, factory } = setup();
    add('reviewer', { factoryId: factory.id, factoryRoleId: 'reviewer' });
    add('otherFm', { factoryId: 'other', factoryRoleId: 'factory-manager' });
    add('profileOne', { userProfileId: '1' });
    add('profileTwo', { userProfileId: '2' });
    const send = (from: string, sessionId: string) => call('session_send_input', {
      sessionId, sequence: 'x', impliedSubmit: false, verify: false,
    }, from);
    await expect(send('profileOne', 'profileTwo')).rejects.toThrow(/another user profile/);
    await expect(send('fm', 'outsider')).rejects.toThrow(/only message sessions inside it/);
    await expect(send('worker', 'attached')).rejects.toThrow(/only its factory manager/);
    expect(h.delivered).toHaveLength(0);
    for (const [from, to] of [['fm', 'worker'], ['sm', 'worker'], ['fm', 'sm'], ['sm', 'reviewer'],
      ['reviewer', 'fm'], ['worker', 'sm'], ['outsider', 'fm'], ['fm', 'outsider'], ['fm', 'otherFm']]) {
      await expect(send(from, to), `${from} to ${to}`).resolves.toMatchObject({ ok: true });
      expect(h.delivered.at(-1)).toEqual({ sessionId: to, text: 'x' });
    }
  });

  it('opens the message door both ways between an outsider and the factory manager', async () => {
    const { h, call } = setup();
    expect(() => h.service.assertMayDeliver('outsider', 'fm', { message: true })).not.toThrow();
    expect(() => h.service.assertMayDeliver('fm', 'outsider', { message: true })).not.toThrow();
    // Past the seal: the harness simply has no draft store.
    // Past the seal: the harness has no Mess store.
    await expect(call('session_draft_get', { sessionId: 'fm' }, 'outsider')).rejects.toThrow(/Drafts are not available/);
    expect(() => h.service.postMess('outsider', 'hello', 'fm')).toThrow(/Mess is not available/);
    expect(() => h.service.postMess('fm', 'hello', 'outsider')).toThrow(/Mess is not available/);
    expect(() => h.service.assertMayDeliver('sm', 'outsider', { message: true })).toThrow(/only message sessions inside it/);
  });

  it('refuses clear, compact and quick compact into a factory, and a member writing out', async () => {
    const { call } = setup();
    for (const tool of ['session_clear', 'session_compact', 'session_quick_compact']) {
      await expect(call(tool, { sessionId: 'sm' }, 'outsider'), tool).rejects.toThrow(/only its factory manager is reachable/);
    }
    await expect(call('session_send_text', { sessionId: 'outsider', text: 'hi' }, 'worker')).rejects.toThrow(/only message sessions inside it/);
  });

  it('refuses another session\'s draft and a Mess poke across the boundary, but not a draft of its own', async () => {
    const { call, h } = setup();
    await expect(call('session_draft_get', { sessionId: 'sm' }, 'outsider')).rejects.toThrow(/only its factory manager is reachable/);
    await expect(call('session_draft_set', { sessionId: 'worker', text: 'x', revision: 0 }, 'outsider')).rejects.toThrow(/only its factory manager is reachable/);
    expect(() => h.service.postMess('outsider', 'hello', 'sm')).toThrow(/only its factory manager is reachable/);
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
    expect(() => h.service.assertMayDeliver('peer:laptop', 'worker')).toThrow(/only its factory manager is reachable/);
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

  it('is refused to every factory role, and to a session attaching itself', async () => {
    const { h, factory, add, call } = setup();
    add('plain');
    for (const caller of ['fm', 'sm', 'worker']) {
      await expect(call('factory_attach', { sessionId: 'plain', factoryId: factory.id }, caller), caller).rejects.toThrow(/not available under the factory role/);
    }
    await expect(call('factory_attach', { sessionId: 'plain', factoryId: factory.id }, 'plain')).rejects.toThrow(/cannot attach itself/);
    expect(h.sessions.get('plain')?.factoryId).toBeUndefined();
    expect(HARD_DENY_TOOLS.has('factory_attach')).toBe(true);
  });

  it('refuses a role session or a session already in a factory', () => {
    const { h, factory } = setup();
    expect(() => h.service.factoryAttach(undefined, 'worker', factory.id)).toThrow(/already belongs/);
    h.sessions.set('rev', { id: 'rev', name: 'rev', cliType: 'claude-code', factoryRoleId: 'reviewer' });
    expect(() => h.service.factoryAttach(undefined, 'rev', factory.id)).toThrow(/only an ad hoc session/);
  });

  it('lets a session outside every factory start a factory manager only for a factory with none running', () => {
    const { h, factory } = setup();
    const start = (caller: string) => h.service.spawnCli('claude-code', h.workDir, 'FM', { creatorSessionId: caller, roleId: 'factory-manager', factoryId: factory.id });
    expect(() => start('outsider')).toThrow(/cannot spawn factory roles/);
    h.sessions.delete('fm');
    expect(() => start('attached')).toThrow(/cannot spawn factory roles/);
    expect(start('outsider').id).toBeTruthy();
  });

  it('cannot spawn factory roles, by factory_spawn or session_create', async () => {
    const { h, factory } = setup();
    await expect(h.service.factorySpawn('attached', { factoryId: factory.id, roleId: 'reviewer', cliTypeId: 'claude-code' })).rejects.toThrow(/cannot/);
    expect(() => h.service.spawnCli('claude-code', h.workDir, 'x', { creatorSessionId: 'attached', roleId: 'reviewer' })).toThrow(/cannot spawn factory roles/);
    expect(() => h.service.spawnCli('claude-code', h.workDir, 'x', { creatorSessionId: 'attached' })).not.toThrow();
  });
});

describe('a factory role cannot rewrite its own confinement', () => {
  it('allows only the FM to change its own worker cap within the configured limits', async () => {
    const { factory, call } = setup();
    const patch = { factoryId: factory.id, maxWorkers: 5 };
    for (const caller of ['sm', 'worker', 'attached']) {
      await expect(call('factory_update', patch, caller)).rejects.toThrow(/not available/);
    }
    await expect(call('factory_update', { ...patch, factoryId: 'other' }, 'fm')).rejects.toThrow(/not available/);
    await expect(call('factory_update', { ...patch, maxWorkers: 17 }, 'fm')).rejects.toThrow(/whole number/);
    await expect(call('factory_update', patch, 'fm')).resolves.toMatchObject({ maxWorkers: 5 });
  });

  it('lets the user, a plain session and the factory\'s own FM set tool pools, role by role, and nobody else', async () => {
    const { factory, call } = setup();
    const set = (toolPools: unknown, caller?: string, factoryId = factory.id) => call('factory_update', { factoryId, toolPools }, caller);
    const worker = [{ cliType: 'codex', max: 2 }];
    for (const caller of ['sm', 'worker', 'attached']) await expect(set({ worker }, caller), caller).rejects.toThrow(/not available/);
    await expect(set({ worker }, 'fm', 'other')).rejects.toThrow(/not available/);
    await expect(set({ worker }, 'fm')).resolves.toMatchObject({ toolPools: { worker } });
    const reviewer = [{ cliType: 'claude-code', max: 1 }];
    await expect(set({ reviewer }, 'outsider')).resolves.toMatchObject({ toolPools: { worker, reviewer } });
    expect((await set({ worker: [] }) as { toolPools: unknown }).toolPools).toEqual({ reviewer });

    await expect(set({ 'factory-manager': worker })).rejects.toThrow(/has no pool/);
    await expect(set({ worker: [{ cliType: 'codex', max: -1 }] })).rejects.toThrow(/whole number/);
    await expect(set({ worker: [{ max: 1 }] })).rejects.toThrow(/unknown CLI type/);
  });

  it('refuses role_set, factory_create, mixed updates and factory_delete to every factory role, and still serves the user and plain sessions', async () => {
    const { h, factory, call } = setup();
    for (const caller of ['fm', 'sm', 'worker']) {
      await expect(call('role_set', { id: 'worker', write: 'any' }, caller), caller).rejects.toThrow(/not available under the factory role/);
      await expect(call('factory_create', { projectId: h.project.id, name: 'X', targetBranch: 'main' }, caller), caller).rejects.toThrow(/not available/);
      await expect(call('factory_update', { factoryId: factory.id, maxWorkers: 16, pushToRemote: false }, caller), caller).rejects.toThrow(/not available/);
      await expect(call('factory_delete', { factoryId: factory.id }, caller), caller).rejects.toThrow(/not available/);
    }
    expect(h.roles.get('worker')?.write).toBe('worktree');
    expect(h.factories.get(factory.id)?.maxWorkers).toBe(3);
    // The user (no session) and a session outside every factory are not role-bound; an attached ad hoc session is inside the seal and does not edit it.
    await expect(call('role_set', { id: 'tester', name: 'T' })).resolves.toMatchObject({ id: 'tester' });
    await expect(call('role_set', { id: 'tester2', name: 'T2' }, 'outsider')).resolves.toMatchObject({ id: 'tester2' });
    await expect(call('role_set', { id: 'tester3', name: 'T3' }, 'attached')).rejects.toThrow(/belongs to a factory/);
    await expect(call('role_set', { id: 'worker', write: 'any' }, 'attached')).rejects.toThrow(/belongs to a factory/);
    await expect(call('factory_update', { factoryId: factory.id, pushToRemote: false }, 'attached')).rejects.toThrow(/belongs to a factory/);
    expect(h.roles.get('worker')?.write).toBe('worktree');
  });
});
