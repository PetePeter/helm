/**
 * Owns the Factory dock pane's descriptor.
 *
 * The pane is always registered, even with no factory: its empty state holds the
 * New factory button, and without it a mouse user on a fresh install (no session
 * for the session menu, no pad for the context button) could not start a factory.
 * The title follows the selected factory, or the New factory form. A tab the user
 * closes stays closed (listed in the View menu) until they reopen it.
 */

import { watch, type WatchStopHandle } from 'vue';
import FactoryPane from '../components/dock/FactoryPane.vue';
import { getPaneDescriptor } from '../dock-types.js';
import { registerDockPane, unregisterDockPane } from '../dock-pane-registry.js';
import { NEW_FACTORY_TITLE, PANE_FACTORY, factoryPaneTitle } from '../factory/factory-pane.js';
import { useFactories } from '../stores/factories.js';
import type { DockWorkspace } from './useDockWorkspace.js';

export interface FactoryPaneOwner {
  start: () => void;
  stop: () => void;
  /** Register and dock the pane now, without waiting for the watcher's next tick. */
  ensureOpen: () => void;
}

export function useFactoryPane(dock: Pick<DockWorkspace, 'ensurePane'>): FactoryPaneOwner {
  const store = useFactories();
  let stopWatching: WatchStopHandle | undefined;

  /** The selected factory's title, the New factory form's, or the generic one for the empty state. */
  function paneTitle(): string {
    if (!store.selected && store.createFor) return NEW_FACTORY_TITLE;
    if (store.showAll && store.factories.length > 1) return 'All factories';
    return factoryPaneTitle(store.selected);
  }

  function reconcile(): void {
    const title = paneTitle();
    if (getPaneDescriptor(PANE_FACTORY)?.title !== title) {
      registerDockPane({
        id: PANE_FACTORY,
        kind: 'view',
        title,
        icon: '🏭',
        shortcut: 'y',
        closable: true,
        home: 'center',
        dynamic: true,
      }, FactoryPane);
    }
    dock.ensurePane(PANE_FACTORY);
  }

  return {
    start() {
      if (stopWatching) return;
      store.start();
      stopWatching = watch(paneTitle, reconcile, { immediate: true });
    },
    stop() {
      stopWatching?.();
      stopWatching = undefined;
      store.stop();
      unregisterDockPane(PANE_FACTORY);
    },
    ensureOpen: reconcile,
  };
}
