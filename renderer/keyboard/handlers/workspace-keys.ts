/**
 * Workspace key handlers — shortcuts that work from any pane.
 *
 * These are `global` scope: they outrank pane and terminal handlers, so
 * Ctrl+Shift+O reaches the dock even while you are typing in a terminal. That
 * used to be decided by a `closest('input, textarea')` guard in MainWindowApp,
 * which matched xterm's hidden helper textarea and killed the shortcuts.
 *
 * Collaborators are injected so the whole set is exercisable without a dock,
 * a terminal manager, or a Pinia store.
 */

import { getDockShortcutPane } from '../../dock-shortcuts.js';
import { PANE_DRAFT, type DockProfileId, type PaneId } from '../../dock-types.js';
import type { KeyHandler } from '../router.js';
import { createNumberKeyHandlers, type NumberKeyDeps } from './number-keys.js';

export interface WorkspaceKeyDeps extends NumberKeyDeps, Partial<PaneCollapseDeps> {
  /** Show a pane. Reveal-vs-toggle policy belongs to the caller, not the keymap. */
  activatePane: (pane: PaneId) => void;
  /** Move the session spine. Panes stay where they are. */
  cycleSession: (direction: 1 | -1) => void;
  spawnSession: () => void;
  closeActiveSession: () => void;
}

/** Two presses of one pane shortcut inside this window collapse its group — near
 *  the Windows double-click default, which the renderer cannot read. */
export const PANE_SHORTCUT_DOUBLE_PRESS_MS = 500;

/** The tab double-tap's keyboard twin; omit to keep shortcuts show-only. */
export interface PaneCollapseDeps {
  collapsePane: (pane: PaneId) => void;
  isPaneCollapsed: (pane: PaneId) => boolean;
  now?: () => number;
}

/** Pane navigation shared by every dock profile. */
export function createDockShortcutKeyHandlers(
  activatePane: (pane: PaneId) => void,
  profile: DockProfileId = 'main',
  collapse?: PaneCollapseDeps,
): KeyHandler[] {
  const now = collapse?.now ?? Date.now;
  // The previous press, and whether it restored a collapsed group — that
  // press's twin must not collapse it straight back (as restoredByFirstTap).
  let last: { pane: PaneId; at: number; restored: boolean } | null = null;
  return [
    {
      id: 'workspace-panes',
      scope: 'global',
      allowInEditable: true,
      handle: (ctx) => {
        const pane = getDockShortcutPane(ctx.event, profile);
        if (!pane) return false;
        if (ctx.event.repeat) return true;
        const at = now();
        if (collapse && last?.pane === pane && at - last.at <= PANE_SHORTCUT_DOUBLE_PRESS_MS) {
          if (!last.restored) collapse.collapsePane(pane);
          last = null;
          return true;
        }
        last = { pane, at, restored: !!collapse?.isPaneCollapsed(pane) };
        activatePane(pane);
        return true;
      },
    },
    {
      id: 'draft-jump',
      scope: 'global',
      allowInEditable: true,
      handle: (ctx) => {
        if (ctx.combo !== 'ctrl+g') return false;
        activatePane(PANE_DRAFT);
        return true;
      },
    },
  ];
}

export function createWorkspaceKeyHandlers(deps: WorkspaceKeyDeps): KeyHandler[] {
  return [
    ...createDockShortcutKeyHandlers(
      deps.activatePane,
      'main',
      deps.collapsePane && deps.isPaneCollapsed
        ? { collapsePane: deps.collapsePane, isPaneCollapsed: deps.isPaneCollapsed, now: deps.now }
        : undefined,
    ),

    {
      id: 'session-cycle',
      scope: 'global',
      allowInEditable: true,
      handle: (ctx) => {
        if (ctx.combo === 'ctrl+tab') { deps.cycleSession(1); return true; }
        if (ctx.combo === 'ctrl+shift+tab') { deps.cycleSession(-1); return true; }
        return false;
      },
    },

    ...createNumberKeyHandlers(deps),

    {
      // Spawning has always worked mid-typing — the opt-in makes that a stated
      // decision rather than a side effect of listener ordering.
      id: 'session-spawn',
      scope: 'global',
      allowInEditable: true,
      handle: (ctx) => {
        if (ctx.combo !== 'ctrl+shift+n') return false;
        deps.spawnSession();
        return true;
      },
    },

    createSessionCloseKeyHandler(deps.closeActiveSession),
  ];
}

/**
 * Ctrl+Shift+W closes the active session. One definition for every window that
 * can close sessions: the main window registers it with the workspace keys, and
 * a grid window registers just this one (it can close sessions but not spawn them).
 */
export function createSessionCloseKeyHandler(closeActiveSession: () => void): KeyHandler {
  return {
    // The active session is the target, regardless of the focused pane or
    // which panes are currently visible. The caller opens the close dialog.
    id: 'session-close',
    scope: 'global',
    allowInEditable: true,
    claims: (ctx) => ctx.activeSessionId !== null,
    handle: (ctx) => {
      if (ctx.combo !== 'ctrl+shift+w') return false;
      closeActiveSession();
      return true;
    },
  };
}
