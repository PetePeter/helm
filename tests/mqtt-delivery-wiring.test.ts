import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const deliverSpy = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../src/session/sequence-delivery.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/session/sequence-delivery.js')>()),
  deliverPromptSequenceToSession: deliverSpy,
}));

import { createProfileRuntime } from '../src/electron/profile-runtime-factory.js';
import { ConfigLoader } from '../src/config/loader.js';
import { PtyManager } from '../src/session/pty-manager.js';

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

describe('MQTT trigger delivery', () => {
  // Regression: MQTT prompts landed in a Codex composer and were never submitted,
  // because this path skipped the verify-and-re-press-Enter recovery other senders use.
  it('verifies delivery and retries the submit, in the background', async () => {
    const root = mkdtempSync(join(tmpdir(), 'helm-mqtt-wiring-'));
    roots.push(root);
    const configDir = join(root, 'profile');
    const globalDir = join(root, 'global');
    mkdirSync(configDir, { recursive: true });
    mkdirSync(globalDir, { recursive: true });
    writeFileSync(join(globalDir, 'settings.yaml'), '{}\n');
    writeFileSync(join(configDir, 'cli-types.yaml'), 'test:\n  name: Test\n  displayName: Test\n');
    const configLoader = new ConfigLoader({ userProfileId: 'A', profileConfigDir: configDir, globalConfigDir: globalDir });
    const runtime = createProfileRuntime({ userProfileId: 'A', configDir, configLoader, ptyManager: new PtyManager() });
    try {
      runtime.sessionManager.addSession({ id: 's1', name: 'mqtt guy', cliType: 'test', processId: 1, workingDir: root });
      runtime.mqttTriggerManager.createRule({ name: 'sms', topic: 'timbre/sms', prompt: 'got {payload}', target: { kind: 'session', sessionId: 's1' } });

      await runtime.mqttTriggerManager.handleMessage('timbre/sms', 'hi');

      expect(deliverSpy).toHaveBeenCalledTimes(1);
      expect(deliverSpy.mock.calls[0][0]).toMatchObject({
        sessionId: 's1',
        literal: true,
        verifyDelivery: { retrySubmit: true, background: true },
      });
    } finally {
      runtime.dispose();
    }
  });
});
