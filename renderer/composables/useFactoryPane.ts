/**
 * Owns the Factory dock pane's descriptor.
 *
 * The pane exists only while the backend reports a factory, so a build without
 * factories never shows an empty tab. Un-registering hides the pane without
 * touching its saved slot (the dock projects it away), which means the tab
 * returns where the user left it when a factory reappears.
 */

import { watch, type WatchStopHandle } from 'vue';
import FactoryPane from '../components/dock/FactoryPane.vue';
import { getPaneDescriptor } from '../dock-types.js';
import { registerDockPane, unregisterDockPane } from '../dock-pane-registry.js';
import { PANE_FACTORY, factoryPaneTitle } from '../factory/factory-pane.js';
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

  function reconcile(): void {
    const factory = store.selected;
    if (!factory) {
      unregisterDockPane(PANE_FACTORY);
      return;
    }
    const title = factoryPaneTitle(factory);
    if (getPaneDescriptor(PANE_FACTORY)?.title !== title) {
      registerDockPane({
        id: PANE_FACTORY,
        kind: 'view',
        title,
        icon: '🏭',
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
      stopWatching = watch(() => (store.selected ? factoryPaneTitle(store.selected) : null), reconcile, { immediate: true });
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
