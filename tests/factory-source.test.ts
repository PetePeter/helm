import { describe, expect, it, vi } from 'vitest';
import { cleanBridgeError, createFactorySource, type FactoryBridge } from '../renderer/factory/factory-source.js';
import type { FactoryStatus } from '../src/types/factory.js';
import { factory } from './factory-test-data.js';

function fakeBridge(overrides: Partial<FactoryBridge> = {}) {
  const listeners = new Set<(status: FactoryStatus) => void>();
  const bridge: FactoryBridge = {
    factoryStatus: async () => ({ factories: [factory('fetched')] }),
    factoryUpdate: async () => ({}),
    onFactoryChanged: callback => { listeners.add(callback); return () => { listeners.delete(callback); }; },
    ...overrides,
  };
  return { bridge, listeners, emit: (status: FactoryStatus) => { for (const l of [...listeners]) l(status); } };
}

describe('createFactorySource status', () => {
  it('survives a factoryStatus rejection with an empty list', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { bridge } = fakeBridge({ factoryStatus: async () => { throw new Error('boom'); } });
    await expect(createFactorySource(bridge).status()).resolves.toEqual({ factories: [] });
    warn.mockRestore();
  });
});

describe('createFactorySource push', () => {
  it('delivers factory:changed statuses until unsubscribed', () => {
    const { bridge, emit, listeners } = fakeBridge();
    const seen: string[][] = [];
    const unsubscribe = createFactorySource(bridge).subscribe(status => seen.push(status.factories.map(f => f.id)));
    emit({ factories: [factory('pushed')] });
    unsubscribe();
    emit({ factories: [factory('late')] });
    expect(seen).toEqual([['pushed']]);
    expect(listeners.size).toBe(0);
  });
});

describe('createFactorySource update', () => {
  it('passes the patch through and reports success', async () => {
    const factoryUpdate = vi.fn(async () => ({}));
    const result = await createFactorySource(fakeBridge({ factoryUpdate }).bridge).update('f1', { maxWorkers: 4 });
    expect(result).toEqual({ ok: true });
    expect(factoryUpdate).toHaveBeenCalledWith('f1', { maxWorkers: 4 });
  });

  it('strips the Electron IPC wrapper from a rejection before it reaches the user', async () => {
    const wrapped = new Error("Error invoking remote method 'factory:update': Error: Target branch does not exist");
    const { bridge } = fakeBridge({ factoryUpdate: async () => { throw wrapped; } });
    expect(await createFactorySource(bridge).update('f', {})).toEqual({ ok: false, error: 'Target branch does not exist' });
    expect(cleanBridgeError('Error: plain')).toBe('plain');
    expect(cleanBridgeError('already clean')).toBe('already clean');
    expect(cleanBridgeError(new Error('Error: '))).toBe('The factory rejected the change.');
  });
});
