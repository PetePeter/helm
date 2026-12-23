/** chat_send is the sole MCP reply tool and routes through the neutral service. */
import { describe, expect, it, vi } from 'vitest';
import { callMcpTool, type McpToolDispatcherDeps } from '../src/mcp/tools/dispatcher.js';
import type { HelmControlService } from '../src/mcp/helm-control-service.js';

function deps(service: unknown): McpToolDispatcherDeps {
  return {
    service: service as HelmControlService,
    setPlanStateWithValidation: () => ({}),
    completePlanWithValidation: () => ({}),
  };
}

function fakeChatService() {
  return { sendChat: vi.fn(async () => ({ ok: true })) };
}

describe('chat_send dispatch', () => {
  it('rejects when no session identity exists', async () => {
    const service = fakeChatService();

    await expect(
      callMcpTool(deps(service), 'chat_send', { message: 'hi' }, {}),
    ).rejects.toThrow('chat_send could not determine your session');
    expect(service.sendChat).not.toHaveBeenCalled();
  });
});

