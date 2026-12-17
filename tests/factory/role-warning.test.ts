/**
 * docs/software-factory.md, "Enforcement levels": a restricted role on a tool that cannot fully
 * enforce it still starts, and says so where nobody clicks a dialog: in the tool result, and for
 * factory_spawn also in the spawning manager's Helm chat. Confinement stays fail-closed: an unknown role still refuses.
 */
import { describe, expect, it, vi } from 'vitest';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { makeFactoryHarness, team } from './factory-harness.js';
import type { ChatBroker } from '../../src/session/chat/chat-broker.js';
import { sessionCreateRoleBlock } from '../../src/session/role-enforcement.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 });

function harness(h: ReturnType<typeof makeFactoryHarness>) {
  const posted: Array<{ sessionId: string; text: string }> = [];
  h.service.setChatBroker({ send: async (m: { sessionId: string; text: string }) => { posted.push(m); return [{ provider: 'desktop', sent: true }]; } } as unknown as ChatBroker);
  const deps: McpToolDispatcherDeps = { service: h.service, setPlanStateWithValidation: () => ({}), completePlanWithValidation: () => ({}) };
  const call = (tool: string, args: Record<string, unknown>, sessionId?: string) => callMcpTool(deps, tool, args, sessionId ? { sessionId } : {});
  return { posted, call };
}

describe('session_create with a restricted role on a weaker tool', () => {
  // Only the user (no caller session) starts a role through session_create, so the result is where it shows.
  it('starts on a tool with no provider, with a None warning in the result', async () => {
    const h = makeFactoryHarness();
    const { posted, call } = harness(h);
    const created = await call('session_create', { cliType: 'plain', dirPath: process.cwd(), roleId: 'reviewer' }) as { id: string; roleWarning?: string };

    expect(h.sessions.get(created.id)).toMatchObject({ factoryRoleId: 'reviewer', roleEnforcement: 'none' });
    expect(created.roleWarning).toMatch(/^Plain tool cannot enforce the Reviewer role at all: .+ The session starts with the role's brief only; nothing stops it from writing\.$/);
    expect(posted).toEqual([]);
  });

  it('warns when the hooks are missing (they are the only limit), and stays silent when fully enforced', async () => {
    const h = makeFactoryHarness();
    const { posted, call } = harness(h);
    h.hooksInstalled.delete('codex');
    const unhooked = await call('session_create', { cliType: 'codex', dirPath: process.cwd(), roleId: 'reviewer' }) as { roleWarning?: string };
    expect(unhooked.roleWarning).toMatch(/^Codex cannot enforce the Reviewer role at all: Hooks are not installed/);

    const full = await call('session_create', { cliType: 'claude-code', dirPath: process.cwd(), roleId: 'reviewer' }) as { roleWarning?: string };
    expect(full).not.toHaveProperty('roleWarning');
    const adhoc = await call('session_create', { cliType: 'plain', dirPath: process.cwd() }) as { roleWarning?: string };
    expect(adhoc).not.toHaveProperty('roleWarning');
  });

  it('still refuses an unknown role: fail-closed', async () => {
    const h = makeFactoryHarness();
    const { call } = harness(h);
    await expect(call('session_create', { cliType: 'plain', dirPath: process.cwd(), roleId: 'janitor' })).rejects.toThrow(/janitor/);
  });
});

describe('factory_spawn on a weaker tool', () => {
  // Copilot has no spawn flag, and its hooks are not installed in the harness: level None.
  it('starts the worker and returns the warning, without posting it to the manager\'s chat (it reached the phone as noise)', async () => {
    const { h, sm } = await team();
    const { posted } = harness(h);
    const plan = h.planManager.create(h.workDir, 'Docs', 'x');
    const result = await h.service.factorySpawn(sm.sessionId, { roleId: 'worker', planId: plan.humanId!, cliTypeId: 'copilot' });

    expect(h.sessions.get(result.sessionId)).toMatchObject({ factoryRoleId: 'worker' });
    expect(result.roleWarning).toMatch(/^Copilot cannot enforce the Worker role at all: /);
    expect(posted).toEqual([]);
  });

  it('adds nothing when the tool enforces the role fully', async () => {
    const { h, sm, worker } = await team();
    const { posted } = harness(h);
    const result = await h.service.factorySpawn(sm.sessionId, { roleId: 'reviewer', cliTypeId: 'claude-code', reviewOf: worker.sessionId });
    expect(result).not.toHaveProperty('roleWarning');
    expect(posted).toEqual([]);
  });
});

describe('the desktop New session role picker (session:create-with-role)', () => {
  // The desktop spawns through the same service method as session_create: same record, same warning.
  it('records the role and its level and returns the same warning session_create does', async () => {
    const h = makeFactoryHarness();
    const { call } = harness(h);
    const viaMcp = await call('session_create', { cliType: 'plain', dirPath: process.cwd(), roleId: 'reviewer' }) as { roleWarning?: string };
    const viaDesktop = await h.service.createSession(undefined, { cliType: 'plain', dirPath: process.cwd(), roleId: 'reviewer' });

    expect(h.sessions.get(viaDesktop.id)).toMatchObject({ factoryRoleId: 'reviewer', roleEnforcement: 'none' });
    expect(viaDesktop.roleWarning).toBe(viaMcp.roleWarning);
  });

  it('refuses a role the picker disables, with the reason the picker shows', async () => {
    const h = makeFactoryHarness();
    const worker = h.roles.resolve('worker');
    const block = sessionCreateRoleBlock(worker);

    expect(block?.hint).toMatch(/factory_spawn/);
    await expect(h.service.createSession(undefined, { cliType: 'claude-code', dirPath: process.cwd(), roleId: 'worker' })).rejects.toThrow(block!.error);
    expect(h.ptyManager.spawn).not.toHaveBeenCalled();
  });
});
