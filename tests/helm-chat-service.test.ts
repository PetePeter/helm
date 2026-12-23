import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigLoader } from '../src/config/loader.js';
import { HelmChatService } from '../src/mcp/services/helm-chat-service.js';
import { ChatBroker } from '../src/session/chat/chat-broker.js';
import type { ChatBridge, ChatOutboundMessage } from '../src/session/chat/chat-bridge.js';
import type { SessionManager } from '../src/session/manager.js';

let configDir = '';

function makeChat(available = true) {
  configDir = mkdtempSync(join(tmpdir(), 'helm-chat-service-'));
  writeFileSync(join(configDir, 'settings.yaml'), 'hapticFeedback: true\nnotifications: true\n');
  const configLoader = new ConfigLoader(configDir);
  configLoader.load();

  const session = { id: 's1', name: 'Alpha', cliType: 'api', apiTool: true };
  const sessionManager = {
    getSession: (id: string) => id === session.id ? session : null,
  } as unknown as SessionManager;
  const service = new HelmChatService(configLoader, sessionManager);
  const sent: ChatOutboundMessage[] = [];
  const broker = new ChatBroker();
  const bridge: ChatBridge = {
    provider: 'recorder',
    isAvailable: () => available,
    sendToSession: async message => {
      sent.push(message);
      return { sent: true };
    },
  };
  broker.register(bridge);
  service.setChatBroker(broker);
  return { service, sent };
}

afterEach(() => {
  if (configDir) rmSync(configDir, { recursive: true, force: true });
  configDir = '';
});

describe('HelmChatService.sendChat', () => {
  it('rejects a missing attachment before fan-out', async () => {
    const { service, sent } = makeChat();

    const result = await service.sendChat('s1', 'see attached', join(configDir, 'missing.txt'));

    expect(result).toMatchObject({ sent: false, reason: expect.stringContaining('File not found') });
    expect(sent).toHaveLength(0);
  });

  it('reports a reply saved to desktop Chat as delivered even when no phone took it (U23)', async () => {
    const { service } = makeChat();
    const broker = new ChatBroker();
    broker.register({
      provider: 'mobile',
      isAvailable: () => true,
      sendToSession: async () => ({ sent: false, saved: true, reason: 'No phone is linked' }),
    });
    service.setChatBroker(broker);

    expect(await service.sendChat('s1', 'done')).toEqual({
      sent: true,
      deliveredTo: ['desktop chat (saved)'],
      notDelivered: ['mobile: No phone is linked'],
    });
  });

  it('resolves caller sessions by ID only', async () => {
    const { service, sent } = makeChat();

    const result = await service.sendChat('Alpha', 'by name');

    expect(result).toMatchObject({ sent: false, reason: expect.stringContaining('not found by ID') });
    expect(sent).toHaveLength(0);
  });
});
