import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFactorySource, useFactories } from '../renderer/stores/factories.js';
import type { FactoryPatch, FactorySource } from '../renderer/factory/factory-source.js';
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
  /** Main changed and says so. */
  push(status: FactoryStatus): void { this.current = status; this.pushStale(status); }
  /** A push whose content is not main's current state. */
  pushStale(status: FactoryStatus): void { for (const p of [...this.pushers]) p(status); }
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
    await vi.waitFor(() => expect(store.factories.map(f => f.id)).toEqual(['a', 'b']));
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
    await vi.waitFor(() => expect(store.selected?.id).toBe('a'));
    store.select('b');
    expect(store.selected?.id).toBe('b');
    source.push({ factories: [factory('a')] });
    await vi.waitFor(() => expect(store.selected?.id).toBe('a'));
    source.push({ factories: [] });
    await vi.waitFor(() => expect(store.selected).toBeUndefined());
  });

  it('keeps a selection made before the factory list arrived', async () => {
    const store = useFactories();
    store.select('b');
    store.start();
    source.push({ factories: [factory('a'), factory('b')] });
    await vi.waitFor(() => expect(store.selected?.id).toBe('b'));
  });

  it('shows the current state after a push that was delivered late', async () => {
    source.current = { factories: [factory('a', [], { paused: false })] };
    const store = useFactories();
    store.start();
    await vi.waitFor(() => expect(store.factories).toHaveLength(1));
    // Main paused it since; the push that arrives now still carries an older state.
    source.current = { factories: [factory('a', [], { paused: true })] };
    source.pushStale({ factories: [factory('a', [], { paused: false })] });
    await vi.waitFor(() => expect(store.factories[0].paused).toBe(true));
  });

  it('picks up a change whose push never came when the session list refreshes', async () => {
    source.current = { factories: [factory('a', [], { paused: false })] };
    const store = useFactories();
    store.start();
    await vi.waitFor(() => expect(store.factories).toHaveLength(1));
    source.current = { factories: [factory('a', [], { paused: true })] };
    store.refreshIfFollowing();
    await vi.waitFor(() => expect(store.factories[0].paused).toBe(true));
  });

  it('joins a burst of pushes into one call at a time and ends on the newest answer', async () => {
    const answers: Array<(status: FactoryStatus) => void> = [];
    source.statusImpl = () => new Promise(resolve => { answers.push(resolve); });
    const store = useFactories();
    store.start();
    for (let i = 0; i < 500; i++) source.pushStale({ factories: [] });
    expect(answers).toHaveLength(1);
    answers[0]({ factories: [factory('old')] });
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]({ factories: [factory('new')] });
    await vi.waitFor(() => expect(store.factories.map(f => f.id)).toEqual(['new']));
    expect(answers).toHaveLength(2);

    source.pushStale({ factories: [] }); // the store is not stuck after a burst
    expect(answers).toHaveLength(3);
  });

  it('keeps the last known factories when a call fails, and recovers on the next push', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    source.current = { factories: [factory('a')] };
    const store = useFactories();
    store.start();
    await vi.waitFor(() => expect(store.factories).toHaveLength(1));
    source.statusImpl = async () => { throw new Error('boom'); };
    await store.refresh();
    expect(store.factories.map(f => f.id)).toEqual(['a']);
    source.statusImpl = async () => source.current;
    source.push({ factories: [factory('a'), factory('b')] });
    await vi.waitFor(() => expect(store.factories.map(f => f.id)).toEqual(['a', 'b']));
    warn.mockRestore();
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

});
