/**
 * How the Factory pane moves the main area around.
 *
 * The pane lives inside the dock but cannot own dock state: activating a pane,
 * switching the terminal and picking the active session are all shell concerns.
 * The shell installs a navigator once; the pane and `openFactoryPane()` call it.
 * That keeps the pane free of a MainWindowApp import and lets the session list
 * open a factory later without holding a dock reference.
 */

import { PANE_CHAT, PANE_TERMINAL, type PaneId } from '../dock-types.js';
import { useFactories } from '../stores/factories.js';
import { PANE_FACTORY } from './factory-pane.js';

export type FactorySessionView = 'terminal' | 'chat';

export interface FactoryNavigator {
  /** Make `sessionId` the active session and show it in the given main-area view. */
  openSession(sessionId: string, view: FactorySessionView): Promise<void>;
  /** Bring the Factory tab to the front, restoring it if the user closed it. */
  showFactoryPane(): Promise<void>;
}

/** The shell operations the navigator is built from. */
export interface FactoryNavigatorDeps {
  /** Full UX transition: active session, terminal switch, sidebar sync. */
  navigateToSession(sessionId: string): Promise<unknown> | unknown;
  /** Thin switch: active session only, no overlay dismissal. */
  activateSession(sessionId: string): unknown;
  syncSidebarToSession(sessionId: string): void;
  activatePane(paneId: PaneId): Promise<void> | void;
}

export function createFactoryNavigator(deps: FactoryNavigatorDeps): FactoryNavigator {
  return {
    async openSession(sessionId, view) {
      if (view === 'terminal') {
        // The pane switch comes last: navigateToSession tears down overlays and
        // would otherwise undo a pane the user is already looking at.
        await deps.navigateToSession(sessionId);
        await deps.activatePane(PANE_TERMINAL);
        return;
      }
      // Chat reads the active session, so the thin switch is all it needs.
      deps.activateSession(sessionId);
      deps.syncSidebarToSession(sessionId);
      await deps.activatePane(PANE_CHAT);
    },
    showFactoryPane: async () => { await deps.activatePane(PANE_FACTORY); },
  };
}

let installed: FactoryNavigator | null = null;

/** Called by the shell; returns the uninstall function. */
export function installFactoryNavigator(navigator: FactoryNavigator): () => void {
  installed = navigator;
  return () => { if (installed === navigator) installed = null; };
}

export function getFactoryNavigator(): FactoryNavigator | null {
  return installed;
}

/**
 * Show a factory in the dock; the entry point the session list calls. Safe
 * before the shell has installed its navigator: the selection is still recorded
 * and the pane shows it as soon as it opens.
 */
export async function openFactoryPane(factoryId: string): Promise<void> {
  useFactories().select(factoryId);
  await getFactoryNavigator()?.showFactoryPane();
}

/** New factory (the session menu, the pane's header): open the pane in create mode on `projectId`. */
export async function openNewFactory(projectId: string | null): Promise<void> {
  useFactories().openCreate(projectId);
  await getFactoryNavigator()?.showFactoryPane();
}
