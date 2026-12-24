/**
 * docs/software-factory.md, "Enforcement levels": a restricted role on a tool that cannot fully
 * enforce it still starts, and says so where nobody clicks a dialog: in the tool result, and for
 * factory_spawn also in the spawning manager's Helm chat. Confinement stays fail-closed: an unknown role still refuses.
 */
import { describe, expect, it, vi } from 'vitest';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { makeFactoryHarness } from './factory-harness.js';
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
});

describe('the desktop New session role picker (session:create-with-role)', () => {
  it('refuses a role the picker disables, with the reason the picker shows', async () => {
    const h = makeFactoryHarness();
    const worker = h.roles.resolve('worker');
    const block = sessionCreateRoleBlock(worker);

    expect(block?.hint).toMatch(/factory_spawn/);
    await expect(h.service.createSession(undefined, { cliType: 'claude-code', dirPath: process.cwd(), roleId: 'worker' })).rejects.toThrow(block!.error);
    expect(h.ptyManager.spawn).not.toHaveBeenCalled();
  });
});
