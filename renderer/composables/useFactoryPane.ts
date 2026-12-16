/**
 * Owns the Factory dock pane's descriptor.
 *
 * The pane exists only while the backend reports a factory, or while the user
 * is creating one (New factory), so a build without factories never shows an empty tab. Un-registering hides the pane without
 * touching its saved slot (the dock projects it away), which means the tab
 * returns where the user left it when a factory reappears.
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

  /** Null while there is nothing to show: no factory and no New factory form. */
  function paneTitle(): string | null {
    if (store.selected) return factoryPaneTitle(store.selected);
    return store.createFor ? NEW_FACTORY_TITLE : null;
  }

  function reconcile(): void {
    const title = paneTitle();
    if (!title) {
      unregisterDockPane(PANE_FACTORY);
      return;
    }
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
