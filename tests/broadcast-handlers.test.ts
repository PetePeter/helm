import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { ipcMain } from 'electron';
import { setupBroadcastHandlers } from '../src/electron/ipc/broadcast-handlers.js';
import { BroadcastService } from '../src/session/broadcast-service.js';
import { RESERVED_BROADCAST_PREVIEW_METHOD, RESERVED_BROADCAST_SEND_METHOD } from '../src/mobile/mobile-gate.js';
import { callMcpTool } from '../src/mcp/tools/dispatcher.js';
import { MCP_TOOLS } from '../src/mcp/tools/definitions.js';
import { InboundCallGate } from '../src/mcp/peer/inbound-call-gate.js';
import { PeerRateLimiter } from '../src/mcp/peer/rate-limiter.js';
import { PeerAuditLog } from '../src/mcp/peer/peer-audit-log.js';

const ID = 'request-0001';

function invoke(channel: string, ...args: unknown[]): Promise<any> {
  const registration = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === channel);
  if (!registration) throw new Error(`No handler registered for ${channel}`);
  return Promise.resolve((registration[1] as (...a: unknown[]) => unknown)({}, ...args));
}

function service(name: string, delivered: string[]) {
  return new BroadcastService({
    sessions: () => [{ id: name, name, cliType: 'claude', processId: 1 }],
    facts: async () => ({ cliEntry: () => ({ provider: 'claude' }), isRunning: () => true, hasCliExited: () => false, isCliLive: () => true, isAtPrompt: () => false }),
    deliver: async id => { delivered.push(id); return { verified: true, targetBusy: false }; },
    wasDelivered: () => false,
    record: async () => {},
  });
}

describe('broadcast IPC', () => {
  beforeEach(() => vi.mocked(ipcMain.handle).mockClear());

  it('previews and sends for the profile active at the time of the call', async () => {
    const delivered: string[] = [];
    const services = { one: service('one', delivered), two: service('two', delivered) };
    let active: keyof typeof services = 'one';
    setupBroadcastHandlers(() => services[active]);

    expect(await invoke('broadcast:preview')).toEqual({
      ok: true, recipients: [{ sessionId: 'one', name: 'one', kind: 'individual' }], skipped: {}, skippedTotal: 0,
    });
    active = 'two';
    expect(await invoke('broadcast:send', { requestId: ID, text: 'hello' })).toMatchObject({
      ok: true, requestId: ID, sent: [{ sessionId: 'two', name: 'two' }],
    });
    expect(delivered).toEqual(['two']);
  });

  it('answers a refused notice as an error instead of throwing', async () => {
    setupBroadcastHandlers(() => service('one', []));
    expect(await invoke('broadcast:send', { requestId: ID, text: ' ' })).toEqual({ ok: false, error: 'The notice is empty' });
    expect(await invoke('broadcast:send')).toMatchObject({ ok: false });
  });
});

describe('broadcast is out of reach for anything but the user', () => {
  const names = [RESERVED_BROADCAST_PREVIEW_METHOD, RESERVED_BROADCAST_SEND_METHOD, 'broadcast:send', 'broadcast_send'];
  const args = { requestId: ID, text: 'hello', source: 'desktop', senderSessionId: 'mobile:device' };
  // Every member throws when touched: a refusal must come before the service is asked anything.
  const untouched = new Proxy({}, { get: (_t, key) => { throw new Error(`service.${String(key)} was reached`); } });
  const dispatch = (method: string, params: unknown, ctx: any) =>
    callMcpTool({ service: untouched } as any, method, params as Record<string, unknown>, ctx);

  it('has no MCP tool', () => {
    expect(MCP_TOOLS.filter(tool => /broadcast/i.test(tool.name))).toEqual([]);
  });

  it.each([
    ['an AI session', { sessionId: 'session-1', sessionName: 'AI' }],
    ['a factory role', { sessionId: 'worker-1', sessionName: 'Worker' }],
    ['a caller naming itself desktop', { sessionId: 'desktop', sessionName: 'Desktop Chat' }],
    ['a caller naming itself a phone', { sessionId: 'mobile:device', sessionName: 'mobile:device' }],
  ])('refuses %s', async (_who, ctx) => {
    for (const name of names) await expect(dispatch(name, args, ctx)).rejects.toThrow(`Unknown tool: ${name}`);
  });

  it('refuses a remote peer that may call everything', async () => {
    const audit = new PeerAuditLog(() => {}, () => 0);
    audit.importAll([]);
    const gate = new InboundCallGate({
      peerConfig: { isInboundAllowed: () => true, get: () => ({ enabled: true }) } as any,
      dispatch,
      rateLimiter: new PeerRateLimiter({ capacity: 100, refillPerMs: 1, now: () => 0 }),
      audit,
      now: () => 0,
    });
    for (const name of names) await expect(gate.handle('mac', name, args)).rejects.toThrow(`Unknown tool: ${name}`);
  });
});
