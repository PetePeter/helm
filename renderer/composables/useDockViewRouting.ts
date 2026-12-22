/**
 * Pane activation for the main shell.
 *
 * The dock layout is the only authority for what is on screen. Terminal, Chat
 * and Plans are ordinary panes: they can share a tab group or sit in docks of
 * their own at the same time, so there is no "main view" to transition.
 *
 * Extracted from `MainWindowApp.vue` so it is testable without a mounted shell.
 */

import { PANE_ARTIFACTS, PANE_CHAT, PANE_PLAN_SCREEN, PANE_TERMINAL, type PaneId } from '../dock-types.js';

/** The dock workspace surface this module drives. */
export interface DockViewRoutingWorkspace {
  isOpen(paneId: PaneId): boolean;
  isVisible(paneId: PaneId): boolean;
  restore(paneId: PaneId): void;
  reveal(paneId: PaneId): void;
  unreveal(paneId: PaneId): void;
  activate(paneId: PaneId): void;
  focusPane(paneId: PaneId, focusedItemId?: string): void;
  close(paneId: PaneId): void;
}

export interface DockViewRoutingDeps {
  dock: DockViewRoutingWorkspace;
  /** Artifacts keeps its content/session state across show and hide. */
  artifacts: { showPanel(): void; hidePanel(): void };
  /** Point the planner canvas at the selected session's directory. */
  bindPlansToActiveSession: () => void;
}

export function createDockViewRouting(deps: DockViewRoutingDeps) {
  const { dock, artifacts } = deps;

  /** Bring a pane forward and focus it, restoring it if the user closed it. */
  function activateDockPane(paneId: PaneId, reveal = false, focusedItemId?: string): void {
    const wasVisible = dock.isOpen(paneId) && dock.isVisible(paneId);
    try {
      if (!dock.isOpen(paneId)) dock.restore(paneId);
      if (reveal) dock.reveal(paneId);
      else dock.activate(paneId);
    } catch {
      return;
    }
    // Coming back to Plans starts at the session's own directory; a canvas
    // already on screen keeps the one the user switched it to.
    if (paneId === PANE_PLAN_SCREEN && !wasVisible) deps.bindPlansToActiveSession();
    if (paneId === PANE_ARTIFACTS) artifacts.showPanel();
    dock.focusPane(paneId, focusedItemId);
  }

  function closeDockPane(paneId: PaneId): void {
    try {
      dock.close(paneId);
    } catch {
      return;
    }
    if (paneId === PANE_ARTIFACTS) artifacts.hidePanel();
  }

  /** "Back" in the planner: to the conversation already showing beside it, else the terminal. */
  function leavePlans(): void {
    activateDockPane([PANE_TERMINAL, PANE_CHAT].find(paneId => dock.isVisible(paneId)) ?? PANE_TERMINAL);
  }

  function onDockAutohideClose(paneId: PaneId): void {
    dock.unreveal(paneId);
    if (paneId === PANE_ARTIFACTS) artifacts.hidePanel();
  }

  return { activateDockPane, closeDockPane, leavePlans, onDockAutohideClose };
}
