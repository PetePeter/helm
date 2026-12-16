import { describe, expect, it, vi } from 'vitest';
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

describe('createFactorySource create (New factory)', () => {
  const params = { projectId: 'p1', name: 'Alpha', targetBranch: 'main' };
  const manager = { cliType: 'claude-code', dirPath: 'C:/repo', initialPrompt: 'Ship it' };

  it('creates the factory, then starts its manager in it as a factory-manager', async () => {
    const started: unknown[] = [];
    const { bridge } = fakeBridge({ createSessionWithRole: async p => { started.push(p); return { id: 'fm-1', roleWarning: 'weak' }; } });
    await expect(createFactorySource(bridge).create(params, manager)).resolves.toEqual({ ok: true, factoryId: 'new-f', roleWarning: 'weak' });
    expect(started).toEqual([{ ...manager, roleId: 'factory-manager', factoryId: 'new-f' }]);
  });

  it('reports a refused factory and starts nothing', async () => {
    const start = vi.fn();
    const { bridge } = fakeBridge({ factoryCreate: async () => { throw new Error("Error invoking remote method 'factory:create': Error: Name taken"); }, createSessionWithRole: start });
    await expect(createFactorySource(bridge).create(params, manager)).resolves.toEqual({ ok: false, error: 'Name taken' });
    expect(start).not.toHaveBeenCalled();
  });

  it('keeps the factory when its manager fails to start, and says so', async () => {
    const { bridge } = fakeBridge({ createSessionWithRole: async () => { throw new Error('no such tool'); } });
    await expect(createFactorySource(bridge).create(params, manager)).resolves.toEqual({ ok: false, factoryId: 'new-f', error: 'The factory was created, but its manager did not start: no such tool' });
  });
});
