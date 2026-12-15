import { describe, expect, it, vi } from 'vitest';
import { cleanBridgeError, createFactorySource, normalizeFactoryStatus, type FactoryBridge } from '../renderer/factory/factory-source.js';
import { factory, member } from './factory-test-data.js';

describe('createFactorySource without a bridge', () => {
  it('degrades to an empty list, a no-op subscription and a refused update', async () => {
    for (const bridge of [undefined, {} as FactoryBridge]) {
      const source = createFactorySource(() => bridge);
      await expect(source.status()).resolves.toEqual({ factories: [] });
      const onStatus = vi.fn();
      const unsubscribe = source.subscribe(onStatus);
      expect(() => unsubscribe()).not.toThrow();
      expect(onStatus).not.toHaveBeenCalled();
      await expect(source.update('f', { name: 'x' })).resolves.toMatchObject({ ok: false });
    }
  });

  it('picks the bridge up lazily once it appears', async () => {
    let bridge: FactoryBridge | undefined;
    const source = createFactorySource(() => bridge);
    await expect(source.status()).resolves.toEqual({ factories: [] });
    bridge = { status: async () => ({ factories: [factory('f1')] }) };
    expect((await source.status()).factories.map(f => f.id)).toEqual(['f1']);
  });

  it('survives a bridge whose status rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const source = createFactorySource(() => ({ status: async () => { throw new Error('boom'); } }));
    await expect(source.status()).resolves.toEqual({ factories: [] });
    warn.mockRestore();
  });
});

describe('normalizeFactoryStatus', () => {
  it('drops malformed factories and members instead of throwing', () => {
    const status = normalizeFactoryStatus({
      factories: [
        null,
        { name: 'no id' },
        { id: 'ok', members: [{ sessionId: '' }, { sessionId: 's1', roleId: 'worker', children: 'nope' }, 7] },
      ],
    });
    expect(status.factories).toHaveLength(1);
    expect(status.factories[0]).toMatchObject({ id: 'ok', name: 'ok', maxWorkers: 0, pushToRemote: false, intakeCount: 0 });
    expect(status.factories[0].members).toEqual([{ sessionId: 's1', name: 's1', roleId: 'worker', children: [] }]);
  });

  it('treats anything but a factories array as empty', () => {
    for (const raw of [undefined, null, 'x', {}, { factories: 'x' }]) expect(normalizeFactoryStatus(raw)).toEqual({ factories: [] });
  });

  it('keeps a pending question only when it names its asker', () => {
    const kept = normalizeFactoryStatus({ factories: [{ id: 'a', pending: { sessionId: 's', roleId: 'factory-manager', question: 'q', at: 3 } }] });
    expect(kept.factories[0].pending).toEqual({ sessionId: 's', roleId: 'factory-manager', question: 'q', at: 3 });
    const dropped = normalizeFactoryStatus({ factories: [{ id: 'a', pending: { question: 'q' } }] });
    expect(dropped.factories[0].pending).toBeUndefined();
  });
});

describe('createFactorySource push', () => {
  function bridgeWith(overrides: Partial<FactoryBridge>) {
    const listeners = new Set<(status?: unknown) => void>();
    const bridge: FactoryBridge = {
      status: async () => ({ factories: [factory('fetched', [member('m', 'worker')])] }),
      onChanged: callback => { listeners.add(callback); return () => { listeners.delete(callback); }; },
      ...overrides,
    };
    return { bridge, emit: (status?: unknown) => { for (const l of [...listeners]) l(status); }, listeners };
  }

  it('delivers a pushed status as-is', () => {
    const { bridge, emit } = bridgeWith({});
    const seen: string[][] = [];
    createFactorySource(() => bridge).subscribe(status => seen.push(status.factories.map(f => f.id)));
    emit({ factories: [factory('pushed')] });
    expect(seen).toEqual([['pushed']]);
  });

  it('answers a bare nudge by re-reading status()', async () => {
    const { bridge, emit } = bridgeWith({});
    const seen: string[][] = [];
    createFactorySource(() => bridge).subscribe(status => seen.push(status.factories.map(f => f.id)));
    emit();
    await vi.waitFor(() => expect(seen).toEqual([['fetched']]));
  });

  it('stops delivering after unsubscribe, including a fetch already in flight', async () => {
    let release: (value: unknown) => void = () => {};
    const { bridge, emit, listeners } = bridgeWith({ status: () => new Promise(resolve => { release = resolve; }) });
    const onStatus = vi.fn();
    const unsubscribe = createFactorySource(() => bridge).subscribe(onStatus);
    emit();
    unsubscribe();
    release({ factories: [factory('late')] });
    await Promise.resolve();
    await Promise.resolve();
    expect(onStatus).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });
});

describe('createFactorySource update', () => {
  it('passes the patch through and reports success', async () => {
    const update = vi.fn(async () => undefined);
    const result = await createFactorySource(() => ({ update })).update('f1', { maxWorkers: 4 });
    expect(result).toEqual({ ok: true });
    expect(update).toHaveBeenCalledWith('f1', { maxWorkers: 4 });
  });

  it('strips the Electron IPC wrapper from a rejection before it reaches the user', async () => {
    const wrapped = new Error("Error invoking remote method 'factory:update': Error: Target branch does not exist");
    const result = await createFactorySource(() => ({ update: async () => { throw wrapped; } })).update('f', {});
    expect(result).toEqual({ ok: false, error: 'Target branch does not exist' });
    expect(cleanBridgeError("Error: plain")).toBe('plain');
    expect(cleanBridgeError("Error invoking remote method 'factory:update': max workers is 16")).toBe('max workers is 16');
    expect(cleanBridgeError('already clean')).toBe('already clean');
    expect(cleanBridgeError(new Error('Error: '))).toBe('The factory rejected the change.');
  });

  it('surfaces a refusal or a throw as an error result', async () => {
    const refused = await createFactorySource(() => ({ update: async () => ({ ok: false, error: 'branch missing' }) })).update('f', {});
    expect(refused).toEqual({ ok: false, error: 'branch missing' });
    const threw = await createFactorySource(() => ({ update: async () => { throw new Error('ipc down'); } })).update('f', {});
    expect(threw).toEqual({ ok: false, error: 'ipc down' });
  });
});
