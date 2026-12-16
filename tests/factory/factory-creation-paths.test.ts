/** Every way to create or re-create a session must respect the factory: no creation path may mint an unconfined or foreign member. */
import { describe, expect, it, vi } from 'vitest';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { makeFactoryHarness } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 });

function setup() {
  const h = makeFactoryHarness();
  const factory = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main' });
  const other = h.factories.create({ projectId: h.project.id, name: 'Beta', targetBranch: 'main' });
  const add = (id: string, extra: Record<string, unknown> = {}) => { h.sessions.set(id, { id, name: id, cliType: 'claude-code', workingDir: h.workDir, ...extra }); };
  add('fm', { factoryId: factory.id, factoryRoleId: 'factory-manager' });
  add('sm', { factoryId: factory.id, factoryRoleId: 'sequence-manager' });
  add('worker', { factoryId: factory.id, factoryRoleId: 'worker' });
  add('worker2', { factoryId: factory.id, factoryRoleId: 'worker' });
  add('attached', { factoryId: factory.id });
  add('outsider');
  add('outsider2');
  add('foreign', { factoryId: other.id, factoryRoleId: 'factory-manager' });
  const deps: McpToolDispatcherDeps = { service: h.service, setPlanStateWithValidation: () => ({}), completePlanWithValidation: () => ({}) };
  const call = (tool: string, args: Record<string, unknown>, sessionId?: string) => callMcpTool(deps, tool, args, sessionId ? { sessionId } : {});
  return { h, factory, add, call };
}

describe('session_create cannot mint factory members', () => {
  it('refuses roleId and factoryId from any session, pointing at factory_spawn', async () => {
    const { h, factory, call } = setup();
    for (const caller of ['fm', 'sm', 'attached', 'outsider']) {
      await expect(call('session_create', { cliType: 'claude-code', dirPath: h.workDir, roleId: 'worker', initialPrompt: 'x', task: 'x' }, caller), caller).rejects.toThrow(/factory_spawn/);
      await expect(call('session_create', { cliType: 'claude-code', dirPath: h.workDir, factoryId: factory.id, roleId: 'factory-manager', initialPrompt: 'x', task: 'x' }, caller), caller).rejects.toThrow(/factory_spawn/);
    }
    expect(h.ptyManager.spawn).not.toHaveBeenCalled();
  });

  it('still lets the user start a factory manager (no caller session, or a phone)', () => {
    const { h, factory } = setup();
    expect(() => h.service.spawnCli('claude-code', h.workDir, 'FM2', { roleId: 'factory-manager', factoryId: factory.id })).not.toThrow();
    expect(() => h.service.spawnCli('claude-code', h.workDir, 'FM3', { creatorSessionId: 'mobile:phone-1', roleId: 'factory-manager', factoryId: factory.id })).not.toThrow();
  });

  it('refuses a plain session_create from a factory role: members create only through factory_spawn', async () => {
    const { h, call } = setup();
    for (const caller of ['fm', 'sm', 'worker']) {
      await expect(call('session_create', { cliType: 'claude-code', dirPath: h.workDir, initialPrompt: 'x', task: 'x' }, caller), caller).rejects.toThrow(/factory_spawn|may not create sessions/);
    }
    expect(h.ptyManager.spawn).not.toHaveBeenCalled();
  });

  it('leaves a plain session_create from an outsider or an attached ad hoc session alone', () => {
    const { h } = setup();
    expect(() => h.service.spawnCli('claude-code', h.workDir, 'x', { creatorSessionId: 'outsider' })).not.toThrow();
    expect(() => h.service.spawnCli('claude-code', h.workDir, 'x', { creatorSessionId: 'attached' })).not.toThrow();
  });
});

describe('session_clone and session_switch_cli', () => {
  it('refuse a factory member as the target, and a member as the caller, unless the caller is the user', async () => {
    const { h, call } = setup();
    for (const [caller, target] of [['outsider', 'worker'], ['outsider', 'fm'], ['fm', 'worker'], ['worker', 'worker'], ['worker', 'outsider'], ['attached', 'outsider']] as const) {
      await expect(call('session_clone', { sessionId: target }, caller), `clone ${caller}->${target}`).rejects.toThrow(/factory/i);
      await expect(call('session_switch_cli', { sessionId: target, cliType: 'codex' }, caller), `switch ${caller}->${target}`).rejects.toThrow(/factory/i);
    }
    expect(h.ptyManager.spawn).not.toHaveBeenCalled();
  });

  it('does not refuse sessions outside any factory', () => {
    const { h } = setup();
    // Past the factory gate the call fails for its own reasons (no transcript in this fake), never with the factory refusal.
    let error: unknown;
    try { h.service.cloneSession('outsider2', { creatorSessionId: 'outsider' }); } catch (caught) { error = caught; }
    expect(String((error as Error | undefined)?.message ?? '')).not.toMatch(/factory/i);
  });

  it('lets the user (no caller) through the factory gate', () => {
    const { h } = setup();
    let error: unknown;
    try { h.service.cloneSession('worker', {}); } catch (caught) { error = caught; }
    expect(String((error as Error | undefined)?.message ?? '')).not.toMatch(/Only the user|factory member/i);
  });
});

describe('scheduler and MQTT deliveries carry the creating session\'s identity', () => {
  function withSchedulers() {
    const s = setup();
    const created: Array<Record<string, unknown>> = [];
    const rules: Array<Record<string, unknown>> = [];
    const tasks = new Map<string, Record<string, unknown>>();
    (s.h.service as any).schedulerService = {
      createTask: (params: Record<string, unknown>) => { created.push(params); return { id: 't1' }; },
      updateTask: () => ({ ok: true }),
      getTask: (id: string) => tasks.get(id) ?? null,
    };
    s.h.service.setMqttTriggerManager({
      createRule: (params: Record<string, unknown>) => { rules.push(params); return { id: 'r1', ...params }; },
      updateRule: (_id: string, params: Record<string, unknown>) => ({ id: 'r1', ...params }),
      getRule: () => null,
    } as never);
    return { ...s, created, rules, tasks };
  }
  const direct = (targetSessionId: string) => ({ title: 't', initialPrompt: 'go', dirPath: '.', scheduledTime: '2030-01-01T00:00:00Z', mode: 'direct', targetSessionId });

  it('lets a member schedule only itself or a member of its own factory', async () => {
    const { call, created } = withSchedulers();
    await expect(call('scheduler_create', direct('outsider'), 'worker')).rejects.toThrow(/only message sessions inside it/);
    await expect(call('scheduler_create', direct('foreign'), 'worker')).rejects.toThrow(/works in factory Beta/);
    await expect(call('scheduler_create', { ...direct('x'), targetSession: 'caller' }, 'worker')).resolves.toMatchObject({ id: 't1' });
    await expect(call('scheduler_create', direct('sm'), 'worker')).resolves.toMatchObject({ id: 't1' });
    expect(created).toHaveLength(2);
  });

  it('refuses a scheduled task that would deliver into a factory from outside it', async () => {
    const { call, created } = withSchedulers();
    await expect(call('scheduler_create', direct('worker'), 'outsider')).rejects.toThrow(/only its factory manager is reachable/);
    expect(created).toHaveLength(0);
    // The user is never restricted.
    await expect(call('scheduler_create', direct('worker'))).resolves.toMatchObject({ id: 't1' });
  });

  it('refuses a member a spawn-mode task: the spawned session would be unconfined', async () => {
    const { call, created } = withSchedulers();
    await expect(call('scheduler_create', { ...direct('worker'), mode: 'spawn', cliType: 'claude-code' }, 'worker')).rejects.toThrow(/factory member/);
    await expect(call('scheduler_create', { title: 't', initialPrompt: 'go', dirPath: '.', scheduledTime: '2030-01-01T00:00:00Z', cliType: 'claude-code' }, 'attached')).rejects.toThrow(/factory member/);
    expect(created).toHaveLength(0);
  });

  it('applies the same rule when a member retargets a task', async () => {
    const { call, tasks } = withSchedulers();
    tasks.set('t1', { id: 't1', mode: 'direct', targetSessionId: 'worker' });
    await expect(call('scheduler_update', { id: 't1', targetSessionId: 'outsider' }, 'worker')).rejects.toThrow(/only message sessions inside it/);
    await expect(call('scheduler_update', { id: 't1', mode: 'spawn' }, 'worker')).rejects.toThrow(/factory member/);
    await expect(call('scheduler_update', { id: 't1', title: 'renamed' }, 'worker')).resolves.toMatchObject({ ok: true });
  });

  it('gates mqtt_rule_create the same way: targets, spawn targets and respawn', async () => {
    const { h, call, rules } = withSchedulers();
    const rule = { name: 'r', topic: 'a/b', prompt: 'p' };
    await expect(call('mqtt_rule_create', { ...rule, sessionId: 'outsider' }, 'worker')).rejects.toThrow(/only message sessions inside it/);
    await expect(call('mqtt_rule_create', { ...rule, sessionId: 'worker' }, 'outsider')).rejects.toThrow(/only its factory manager is reachable/);
    await expect(call('mqtt_rule_create', { ...rule, cliType: 'claude-code', dirPath: h.workDir }, 'worker')).rejects.toThrow(/factory member/);
    await expect(call('mqtt_rule_create', { ...rule, targetSession: 'caller', onClose: 'respawn' }, 'worker')).rejects.toThrow(/factory member/);
    expect(rules).toHaveLength(0);
    await expect(call('mqtt_rule_create', { ...rule, targetSession: 'caller' }, 'worker')).resolves.toMatchObject({ id: 'r1' });
    await expect(call('mqtt_rule_create', { ...rule, sessionId: 'worker' })).resolves.toMatchObject({ id: 'r1' });
    await expect(call('mqtt_rule_create', { ...rule, cliType: 'claude-code', dirPath: h.workDir }, 'outsider')).resolves.toMatchObject({ id: 'r1' });
  });

  it('gates mqtt_rule_update retargeting', async () => {
    const { call } = withSchedulers();
    await expect(call('mqtt_rule_update', { id: 'r1', sessionId: 'outsider' }, 'worker')).rejects.toThrow(/only message sessions inside it/);
  });
});
