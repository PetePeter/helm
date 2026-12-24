import { describe, expect, it, vi } from 'vitest';
import { HARD_DENY_TOOLS } from '../../src/mcp/peer/inbound-call-gate.js';
import { MCP_TOOLS } from '../../src/mcp/tools/definitions.js';
import { getAvailableTools } from '../../src/mcp/guides/available-tools.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('role_* MCP tools', () => {
  it('role_set is hard-denied to peers and phones, and every role tool is documented', () => {
    expect(HARD_DENY_TOOLS.has('role_set')).toBe(true);
    for (const name of ['role_list', 'role_get', 'role_set', 'factory_create', 'factory_list', 'factory_get', 'factory_update', 'factory_delete']) {
      expect(MCP_TOOLS.some(t => t.name === name)).toBe(true);
      expect(getAvailableTools().some(t => t.name === name)).toBe(true);
    }
  });
});
