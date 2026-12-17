/** Every MCP tool that names a session meets the seal; a role holder's surface is a deny-list. Probes that got through before are refused here. */
import { describe, expect, it, vi } from 'vitest';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { assertFactoryToolAllowed } from '../../src/mcp/factory-tool-gate.js';
import { dirname, join } from 'node:path';
import { makeFactoryHarness } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 });

function setup() {
  const h = makeFactoryHarness();
  const factory = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main' });
  const add = (id: string, extra: Record<string, unknown> = {}) => { h.sessions.set(id, { id, name: id, cliType: 'claude-code', ...extra }); };
  add('fm', { factoryId: factory.id, factoryRoleId: 'factory-manager', workingDir: h.workDir });
  add('sm', { factoryId: factory.id, factoryRoleId: 'sequence-manager', workingDir: h.workDir });
  add('worker', { factoryId: factory.id, factoryRoleId: 'worker', workingDir: h.workDir });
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
      await expect(call(tool, args(target), 'outsider'), `${tool} outsider -> ${target}`).rejects.toThrow(/only its factory manager is reachable|only message sessions inside it|only the factory manager/);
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
  it.each(denied)('refuses %s to every factory role but the factory manager (full access)', (tool) => {
    const { gate } = setup();
    for (const caller of ['sm', 'worker']) {
      expect(() => gate(tool, {}, caller), `${caller} ${tool}`).toThrow(/not available under the factory role/);
    }
    expect(() => gate(tool, {}, 'fm'), `fm ${tool}`).not.toThrow();
  });

  it('lets the factory manager read files outside its worktree; the other roles stay inside theirs', () => {
    const { gate, h } = setup();
    const filePath = join(dirname(h.workDir), 'elsewhere.md');
    expect(() => gate('artifact_create', { title: 't', kind: 'markdown', filePath }, 'fm')).not.toThrow();
    expect(() => gate('artifact_create', { title: 't', kind: 'markdown', filePath }, 'sm')).toThrow(/outside/);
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

describe('the seal covers every tool with a session reference by default', () => {
  it('seals tools nobody listed: artifacts, rename, todos, and a tool that does not exist yet', () => {
    const { gate } = setup();
    for (const tool of ['session_artifact_list', 'session_artifact_get', 'session_artifact_create', 'session_artifact_delete', 'session_artifact_update', 'session_rename',
      'session_todo_list', 'session_eta_set', 'session_draft_get', 'some_future_session_tool']) {
      expect(() => gate(tool, { sessionId: 'worker' }, 'outsider'), `${tool} outsider -> worker`).toThrow(/only its factory manager is reachable|only the factory manager/);
      expect(() => gate(tool, { sessionId: 'outsider2' }, 'worker'), `${tool} worker -> outsider`).toThrow(/only message sessions inside it/);
      expect(() => gate(tool, { sessionId: 'worker' }, 'fm'), `${tool} fm -> worker`).not.toThrow();
      expect(() => gate(tool, { sessionId: 'outsider2' }, 'outsider'), `${tool} outsider -> outsider2`).not.toThrow();
      expect(() => gate(tool, { sessionId: 'worker' }), `${tool} user`).not.toThrow();
    }
  });

  it('seals session_rename by name as well as by id, and leaves the exempt tool alone', () => {
    const { gate } = setup();
    expect(() => gate('session_rename', { name: 'worker', newName: 'x' }, 'outsider')).toThrow(/only its factory manager is reachable/);
    expect(() => gate('session_info', { sessionId: 'worker' }, 'outsider')).not.toThrow();
  });

  it('applies the message boundary to raw input for every role', () => {
    const { gate, add, factory } = setup();
    add('reviewer', { factoryId: factory.id, factoryRoleId: 'reviewer' });
    add('otherWorker', { factoryId: 'other', factoryRoleId: 'worker' });
    for (const caller of ['fm', 'sm', 'worker', 'reviewer', 'attached', 'outsider']) {
      for (const sessionId of ['fm', 'sm', 'worker', 'reviewer', 'attached', 'outsider', 'otherWorker']) {
        if (caller === sessionId) continue;
        const allowed = (tool: string) => {
          try { gate(tool, { sessionId }, caller); return true; }
          catch { return false; }
        };
        expect(allowed('session_send_input'), `${caller} to ${sessionId}`).toBe(allowed('session_send_text'));
      }
    }
  });
});

describe('a role holder reads and writes files only inside its own worktree', () => {
  function withWorktree() {
    const s = setup();
    s.add('wt-worker', { factoryId: s.factory.id, factoryRoleId: 'worker', workingDir: s.h.workDir });
    return s;
  }
  const inside = (h: ReturnType<typeof setup>['h'], ...parts: string[]) => join(h.workDir, ...parts);

  it('refuses a filePath outside the worktree for every tool that reads one, nested attachments included', () => {
    const { h, gate } = withWorktree();
    const outside = join(h.workDir, '..', 'secrets.txt');
    for (const [tool, args] of [
      ['artifact_create', { title: 't', kind: 'markdown', filePath: outside }],
      ['artifact_update', { id: 'a', filePath: outside }],
      ['chat_send', { message: 'x', filePath: outside }],
      ['plan_attachment_add', { planId: 'P-1', filePath: outside }],
      ['memory_attachment_add', { memoryId: 'm', filename: 'x', filePath: outside }],
      ['user_task_add', { title: 't', attach: [{ filePath: outside }] }],
    ] as const) {
      expect(() => gate(tool, { ...args }, 'wt-worker'), tool).toThrow(/outside|only inside your own worktree/);
    }
  });

  it('refuses the usual ways to name a file elsewhere: Helm\'s config, .git, ~, variables, a link out', () => {
    const { h, gate } = withWorktree();
    for (const filePath of [join(dirname(h.paths.rolesFile), 'settings.yaml'), join(h.paths.rolesFile, 'x.json'), inside(h, '.git', 'config'), '~/.ssh/id_ed25519', '$HOME/.ssh/id', '%USERPROFILE%\\.ssh\\id', '../outside.txt', 'C:\\Windows\\win.ini']) {
      expect(() => gate('artifact_create', { title: 't', kind: 'markdown', filePath }, 'wt-worker'), filePath).toThrow(/worktree/);
    }
  });

  it('allows a file inside the worktree, absolute or relative, and ignores a role holder with no file argument', () => {
    const { h, gate } = withWorktree();
    expect(() => gate('artifact_create', { title: 't', kind: 'markdown', filePath: inside(h, 'a.txt') }, 'wt-worker')).not.toThrow();
    expect(() => gate('artifact_create', { title: 't', kind: 'markdown', filePath: 'docs/report.md' }, 'wt-worker')).not.toThrow();
    expect(() => gate('artifact_create', { title: 't', kind: 'markdown', content: 'x' }, 'wt-worker')).not.toThrow();
  });

  it('holds session_export to the worktree too, since the CLI writes where it is told', () => {
    const { h, gate } = withWorktree();
    expect(() => gate('session_export', { sessionId: 'wt-worker', path: inside(h, 'export.md') }, 'wt-worker')).not.toThrow();
    expect(() => gate('session_export', { sessionId: 'wt-worker', path: join(h.workDir, '..', 'export.md') }, 'wt-worker')).toThrow(/outside/);
    expect(() => gate('session_export', { sessionId: 'wt-worker', path: join(dirname(h.paths.rolesFile), 'x.md') }, 'wt-worker')).toThrow(/outside/);
  });

  it('refuses a role holder whose worktree is unknown, and does not restrict a session that holds no role', () => {
    const { h, gate, add, factory } = setup();
    add('no-worktree', { factoryId: factory.id, factoryRoleId: 'worker' });
    expect(() => gate('artifact_create', { title: 't', kind: 'markdown', filePath: join(h.workDir, 'a.txt') }, 'no-worktree')).toThrow(/worktree is unknown/);
    expect(() => gate('artifact_create', { title: 't', kind: 'markdown', filePath: 'C:\\anywhere\\a.txt' }, 'outsider')).not.toThrow();
    expect(() => gate('artifact_create', { title: 't', kind: 'markdown', filePath: 'C:\\anywhere\\a.txt' }, 'attached')).not.toThrow();
  });
});

describe('shell sessions: any factory member may open, drive and close them (the user\'s call)', () => {
  it('lets every role create a shell (a CLI type with no provider), never an LLM session', async () => {
    const { call, h } = setup();
    for (const caller of ['fm', 'sm', 'worker']) {
      const created = await call('session_create', { cliType: 'plain', dirPath: h.workDir }, caller) as { id: string };
      // A tool, not a team member: no parent to block its merge or idle close, and visible to the user.
      expect(h.sessions.get(created.id), caller).not.toHaveProperty('createdBySessionId');
      expect(h.sessions.get(created.id)?.hidden, caller).toBeFalsy();
      await expect(call('session_create', { cliType: 'claude-code', dirPath: h.workDir }, caller), caller).rejects.toThrow(/factory_spawn/);
      await expect(call('session_create', { cliType: 'plain', dirPath: h.workDir, roleId: 'reviewer' }, caller), caller).rejects.toThrow(/factory_spawn|factory roles/);
    }
  });

  it('lets every role message, read and close any shell outside the factory, but not an LLM session outside it', async () => {
    const { call, add } = setup();
    for (const caller of ['fm', 'sm', 'worker']) {
      add(`shell-${caller}`, { cliType: 'plain' });
      await expect(call('session_send_text', { sessionId: `shell-${caller}`, text: 'ls' }, caller), caller).resolves.toBeDefined();
      await expect(call('session_read_terminal', { sessionId: `shell-${caller}` }, caller), caller).resolves.toBeDefined();
      await expect(call('session_close', { sessionId: `shell-${caller}` }, caller), caller).resolves.toBeDefined();
    }
    for (const caller of ['sm', 'worker']) {
      await expect(call('session_send_text', { sessionId: 'outsider', text: 'hi' }, caller), caller).rejects.toThrow(/only message sessions inside it/);
    }
    await expect(call('session_close', { sessionId: 'outsider' }, 'fm')).rejects.toThrow(/only message sessions inside it/);
  });
});
