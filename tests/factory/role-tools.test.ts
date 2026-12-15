import { describe, expect, it, vi } from 'vitest';
import { callMcpTool, type McpToolDispatcherDeps } from '../../src/mcp/tools/dispatcher.js';
import { HARD_DENY_TOOLS } from '../../src/mcp/peer/inbound-call-gate.js';
import { MCP_TOOLS } from '../../src/mcp/tools/definitions.js';
import { getAvailableTools } from '../../src/mcp/guides/available-tools.js';
import { makeFactoryHarness } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

function setup() {
  const h = makeFactoryHarness();
  const deps: McpToolDispatcherDeps = {
    service: h.service,
    setPlanStateWithValidation: () => ({}),
    completePlanWithValidation: () => ({}),
  };
  return { h, call: (tool: string, args: Record<string, unknown> = {}) => callMcpTool(deps, tool, args, { sessionId: 'caller' }) };
}

describe('role_* MCP tools', () => {
  it('role_list shows the four built-ins; role_get fails clearly for an unknown id', async () => {
    const { call } = setup();
    const roles = await call('role_list') as Array<{ id: string }>;
    expect(roles.map(r => r.id)).toEqual(['adhoc', 'factory-manager', 'sequence-manager', 'worker', 'reviewer']);
    await expect(call('role_get', { id: 'nope' })).rejects.toThrow(/Role not found/);
  });

  it('role_set creates a role, patches it, and persists each change', async () => {
    const { h, call } = setup();
    await call('role_set', { id: 'tester', name: 'Tester', write: 'worktree', canSpawn: false, brief: 'Test things.' });
    await call('role_set', { id: 'tester', brief: 'Test harder.' });
    expect(await call('role_get', { id: 'tester' })).toMatchObject({ name: 'Tester', write: 'worktree', brief: 'Test harder.' });
    expect(h.savedRoles).toHaveLength(2);
  });

  it('role_set rejects a bad write scope and the adhoc role', async () => {
    const { call } = setup();
    await expect(call('role_set', { id: 'x', write: 'sideways' })).rejects.toThrow(/write must be one of/);
    await expect(call('role_set', { id: 'adhoc', write: 'none' })).rejects.toThrow(/adhoc/);
  });

  it('role_set is hard-denied to peers and phones, and every role tool is documented', () => {
    expect(HARD_DENY_TOOLS.has('role_set')).toBe(true);
    for (const name of ['role_list', 'role_get', 'role_set', 'factory_create', 'factory_list', 'factory_get', 'factory_update', 'factory_delete']) {
      expect(MCP_TOOLS.some(t => t.name === name)).toBe(true);
      expect(getAvailableTools().some(t => t.name === name)).toBe(true);
    }
  });
});
