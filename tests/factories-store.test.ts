import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFactorySource, useFactories } from '../renderer/stores/factories.js';
import { EMPTY_FACTORY_STATUS, createFactorySource, type FactoryPatch, type FactorySource } from '../renderer/factory/factory-source.js';
import type { FactoryStatus } from '../src/types/factory.js';
import { factory } from './factory-test-data.js';

class FakeSource implements FactorySource {
  current: FactoryStatus = { factories: [] };
  pushers = new Set<(status: FactoryStatus) => void>();
  updates: Array<[string, FactoryPatch]> = [];
  updateResult: Awaited<ReturnType<FactorySource['update']>> = { ok: true };
  statusImpl: () => Promise<FactoryStatus> = async () => this.current;

  status(): Promise<FactoryStatus> { return this.statusImpl(); }
  subscribe(onStatus: (status: FactoryStatus) => void): () => void {
    this.pushers.add(onStatus);
    return () => { this.pushers.delete(onStatus); };
  }
  async update(id: string, patch: FactoryPatch) {
    this.updates.push([id, patch]);
    return this.updateResult;
  }
  push(status: FactoryStatus): void { for (const p of [...this.pushers]) p(status); }
}

let source: FakeSource;
beforeEach(() => {
  source = new FakeSource();
  setFactorySource(source);
});
afterEach(() => {
  useFactories().stop();
});

describe('useFactories', () => {
  it('loads the status on start and follows pushes', async () => {
    source.current = { factories: [factory('a')] };
    const store = useFactories();
    store.start();
    await vi.waitFor(() => expect(store.factories.map(f => f.id)).toEqual(['a']));
    source.push({ factories: [factory('a'), factory('b')] });
    expect(store.factories.map(f => f.id)).toEqual(['a', 'b']);
  });

  it('subscribes once however often it is started, and stops cleanly', async () => {
    const store = useFactories();
    store.start();
    store.start();
    expect(source.pushers.size).toBe(1);
    store.stop();
    expect(source.pushers.size).toBe(0);
  });

  it('shows the selected factory, else the first, and recovers when the selection disappears', async () => {
    const store = useFactories();
    store.start();
    source.push({ factories: [factory('a'), factory('b')] });
    expect(store.selected?.id).toBe('a');
    store.select('b');
    expect(store.selected?.id).toBe('b');
    source.push({ factories: [factory('a')] });
    expect(store.selected?.id).toBe('a');
    source.push({ factories: [] });
    expect(store.selected).toBeUndefined();
  });

  it('keeps a selection made before the factory list arrived', async () => {
    const store = useFactories();
    store.select('b');
    store.start();
    source.push({ factories: [factory('a'), factory('b')] });
    expect(store.selected?.id).toBe('b');
  });

  it('lets a push win over an older fetch still in flight', async () => {
    let release: (status: FactoryStatus) => void = () => {};
    source.statusImpl = () => new Promise(resolve => { release = resolve; });
    const store = useFactories();
    store.start();
    source.push({ factories: [factory('fresh')] });
    release({ factories: [factory('stale')] });
    await Promise.resolve();
    await Promise.resolve();
    expect(store.factories.map(f => f.id)).toEqual(['fresh']);
  });

  it('toggles manager collapse by session id', () => {
    const store = useFactories();
    store.toggleCollapsed('sm-a');
    expect(store.collapsed.has('sm-a')).toBe(true);
    store.toggleCollapsed('sm-a');
    expect(store.collapsed.has('sm-a')).toBe(false);
  });

  it('sends updates through the source and re-reads on success only', async () => {
    source.current = { factories: [factory('a', [], { maxWorkers: 3 })] };
    const store = useFactories();
    store.start();
    await vi.waitFor(() => expect(store.factories).toHaveLength(1));
    source.current = { factories: [factory('a', [], { maxWorkers: 5 })] };
    await expect(store.update('a', { maxWorkers: 5 })).resolves.toEqual({ ok: true });
    expect(source.updates).toEqual([['a', { maxWorkers: 5 }]]);
    expect(store.factories[0].maxWorkers).toBe(5);

    source.updateResult = { ok: false, error: 'nope' };
    source.current = { factories: [factory('a', [], { maxWorkers: 99 })] };
    await expect(store.update('a', { maxWorkers: 9 })).resolves.toEqual({ ok: false, error: 'nope' });
    expect(store.factories[0].maxWorkers).toBe(5);
  });

  it('does not call the backend for an empty patch', async () => {
    await expect(useFactories().update('a', {})).resolves.toEqual({ ok: true });
    expect(source.updates).toEqual([]);
  });

  it('stays empty and editable-less against a build with no factory bridge', async () => {
    setFactorySource(createFactorySource(() => undefined));
    const store = useFactories();
    store.start();
    await vi.waitFor(() => expect(store.loaded).toBe(true));
    expect(store.factories).toEqual(EMPTY_FACTORY_STATUS.factories);
    expect(store.selected).toBeUndefined();
    await expect(store.update('a', { name: 'x' })).resolves.toMatchObject({ ok: false });
  });
});
