import { describe, expect, it } from 'vitest';
import { cleanBridgeError, createFactorySource, type FactoryBridge } from '../renderer/factory/factory-source.js';
import type { FactoryStatus } from '../src/types/factory.js';
import { factory } from './factory-test-data.js';

function fakeBridge(overrides: Partial<FactoryBridge> = {}) {
  const listeners = new Set<(status: FactoryStatus) => void>();
  const bridge: FactoryBridge = {
    factoryStatus: async () => ({ factories: [factory('fetched')] }),
    factoryUpdate: async () => ({}),
    factoryCreate: async params => ({ id: 'new-f', ...params }),
    createSessionWithRole: async () => ({ id: 'fm-1' }),
    onFactoryChanged: callback => { listeners.add(callback); return () => { listeners.delete(callback); }; },
    ...overrides,
  };
  return { bridge, listeners, emit: (status: FactoryStatus) => { for (const l of [...listeners]) l(status); } };
}

describe('createFactorySource status', () => {
  it('reports a failed read instead of answering "no factories"', async () => {
    const { bridge } = fakeBridge({ factoryStatus: async () => { throw new Error('boom'); } });
    await expect(createFactorySource(bridge).status()).rejects.toThrow('boom');
  });
});

describe('createFactorySource update', () => {
  it('strips the Electron IPC wrapper from a rejection before it reaches the user', async () => {
    const wrapped = new Error("Error invoking remote method 'factory:update': Error: Target branch does not exist");
    const { bridge } = fakeBridge({ factoryUpdate: async () => { throw wrapped; } });
    expect(await createFactorySource(bridge).update('f', {})).toEqual({ ok: false, error: 'Target branch does not exist' });
    expect(cleanBridgeError('Error: plain')).toBe('plain');
    expect(cleanBridgeError('already clean')).toBe('already clean');
    expect(cleanBridgeError(new Error('Error: '))).toBe('The factory rejected the change.');
  });
});

describe('createFactorySource create (New factory)', () => {
  const params = { projectId: 'p1', name: 'Alpha', targetBranch: 'main' };
  const manager = { cliType: 'claude-code', dirPath: 'C:/repo', initialPrompt: 'Ship it' };

  it('keeps the factory when its manager fails to start, and says so', async () => {
    const { bridge } = fakeBridge({ createSessionWithRole: async () => { throw new Error('no such tool'); } });
    await expect(createFactorySource(bridge).create(params, manager)).resolves.toEqual({ ok: false, factoryId: 'new-f', error: 'The factory was created, but its manager did not start: no such tool' });
  });
});
