/** @vitest-environment jsdom */

import { afterEach, describe, expect, it } from 'vitest';
import { nextTick } from 'vue';
import { useFactoryPane } from '../renderer/composables/useFactoryPane.js';
import { useDockWorkspace } from '../renderer/composables/useDockWorkspace.js';
import { createDefaultLayout } from '../renderer/dock-layout.js';
import { getPaneDescriptor } from '../renderer/dock-types.js';
import { getDockShortcutPane } from '../renderer/dock-shortcuts.js';
import { getPaneComponent } from '../renderer/dock-pane-registry.js';
import { PANE_FACTORY } from '../renderer/factory/factory-pane.js';
import { setFactorySource, useFactories } from '../renderer/stores/factories.js';
import type { FactoryPatch, FactorySource } from '../renderer/factory/factory-source.js';
import type { FactoryStatus } from '../src/types/factory.js';
import { factory } from './factory-test-data.js';

class PushSource implements FactorySource {
  listeners = new Set<(status: FactoryStatus) => void>();
  constructor(public current: FactoryStatus) {}
  async status() { return this.current; }
  subscribe(cb: (status: FactoryStatus) => void) {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }
  async update(_id: string, _patch: FactoryPatch) { return { ok: true as const }; }
  async create(params: { name: string }) {
    this.push({ factories: [...this.current.factories, factory('created', [], { name: params.name })] });
    return { ok: true as const, factoryId: 'created' };
  }
  push(status: FactoryStatus) { this.current = status; for (const l of [...this.listeners]) l(status); }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) { await nextTick(); await Promise.resolve(); }
}

async function makeDock() {
  const dock = useDockWorkspace(undefined, {
    persistence: { load: () => createDefaultLayout(), save: () => {} },
  });
  await dock.loadPersisted();
  return dock;
}

const owners: Array<{ stop: () => void }> = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.stop();
});

function begin(dock: Awaited<ReturnType<typeof makeDock>>, source: PushSource) {
  setFactorySource(source);
  const owner = useFactoryPane(dock);
  owners.push(owner);
  owner.start();
  return owner;
}

describe('useFactoryPane', () => {
  it('registers a centre view pane titled with the selected factory and docks it', async () => {
    const dock = await makeDock();
    begin(dock, new PushSource({ factories: [factory('a', [], { name: 'ux-fix' })] }));
    await flush();

    expect(getPaneDescriptor(PANE_FACTORY)).toMatchObject({ kind: 'view', title: 'ux-fix', home: 'center', dynamic: true });
    expect(getPaneComponent(PANE_FACTORY)).toBeDefined();
    expect(dock.paneOrder.value).toContain(PANE_FACTORY);
  });

  it('answers Ctrl+Shift+Y with no factory yet', async () => {
    const dock = await makeDock();
    begin(dock, new PushSource({ factories: [] }));
    await flush();

    expect(getDockShortcutPane({ key: 'Y', ctrlKey: true, shiftKey: true, metaKey: false, altKey: false })).toBe(PANE_FACTORY);
  });

  it('retitles the tab when the factory is renamed or another is selected', async () => {
    const dock = await makeDock();
    const source = new PushSource({ factories: [factory('a', [], { name: 'one' }), factory('b', [], { name: 'two' })] });
    begin(dock, source);
    await flush();
    expect(getPaneDescriptor(PANE_FACTORY)?.title).toBe('one');

    useFactories().showAll = true;
    await flush();
    expect(getPaneDescriptor(PANE_FACTORY)?.title).toBe('All factories');
    useFactories().select('b');
    await flush();
    expect(getPaneDescriptor(PANE_FACTORY)?.title).toBe('two');

    source.push({ factories: [factory('a', [], { name: 'one' }), factory('b', [], { name: 'two renamed' })] });
    await flush();
    expect(getPaneDescriptor(PANE_FACTORY)?.title).toBe('two renamed');
  });

  it('with no factory, still docks the tab titled Factory (its empty state offers New factory), so a mouse user can start one', async () => {
    const dock = await makeDock();
    const source = new PushSource({ factories: [] });
    begin(dock, source);
    await flush();
    expect(getPaneDescriptor(PANE_FACTORY)).toMatchObject({ title: 'Factory', closable: true });
    expect(dock.paneOrder.value).toContain(PANE_FACTORY);

    source.push({ factories: [factory('a', [], { name: 'one' })] });
    await flush();
    expect(getPaneDescriptor(PANE_FACTORY)?.title).toBe('one');

    source.push({ factories: [] });
    await flush();
    expect(getPaneDescriptor(PANE_FACTORY)?.title).toBe('Factory');
    expect(dock.paneOrder.value).toContain(PANE_FACTORY);
  });

  it('a Factory tab the user closed with no factory stays registered, listed as closed in the View menu', async () => {
    const dock = await makeDock();
    begin(dock, new PushSource({ factories: [] }));
    await flush();
    dock.close(PANE_FACTORY);
    await flush();
    expect(getPaneDescriptor(PANE_FACTORY)).toBeDefined();
    expect(dock.closedPanes.value).toContain(PANE_FACTORY);
  });

  it('does not reopen a pane the user closed when the status changes again', async () => {
    const dock = await makeDock();
    const source = new PushSource({ factories: [factory('a', [], { name: 'one' })] });
    begin(dock, source);
    await flush();
    dock.close(PANE_FACTORY);
    source.push({ factories: [factory('a', [], { name: 'one renamed' })] });
    await flush();
    expect(dock.closedPanes.value).toContain(PANE_FACTORY);
    expect(dock.paneOrder.value).not.toContain(PANE_FACTORY);
  });

  it('ensureOpen registers immediately, for a pane requested in the same tick as the selection', async () => {
    const dock = await makeDock();
    const source = new PushSource({ factories: [factory('a', [], { name: 'one' })] });
    setFactorySource(source);
    const owner = useFactoryPane(dock);
    owners.push(owner);
    useFactories().start();
    await flush();
    owner.ensureOpen();
    expect(getPaneDescriptor(PANE_FACTORY)?.title).toBe('one');
    expect(dock.paneOrder.value).toContain(PANE_FACTORY);
  });

  it('with no factory, New factory shows the tab in create mode until the form closes', async () => {
    const dock = await makeDock();
    begin(dock, new PushSource({ factories: [] }));
    await flush();
    const store = useFactories();

    store.openCreate('p1');
    await flush();
    expect(getPaneDescriptor(PANE_FACTORY)?.title).toBe('New factory');
    expect(dock.paneOrder.value).toContain(PANE_FACTORY);

    store.closeCreate();
    await flush();
    expect(getPaneDescriptor(PANE_FACTORY)?.title).toBe('Factory');
  });

  it('creating selects the new factory and leaves create mode', async () => {
    const dock = await makeDock();
    begin(dock, new PushSource({ factories: [factory('a', [], { name: 'one' })] }));
    await flush();
    const store = useFactories();
    store.openCreate('p1');

    const result = await store.create({ projectId: 'p1', name: 'two', targetBranch: 'main' }, { cliType: 'claude-code', dirPath: 'C:/r' });
    await flush();

    expect(result.ok).toBe(true);
    expect(store.createFor).toBeNull();
    expect(getPaneDescriptor(PANE_FACTORY)?.title).toBe('two');
  });
});
