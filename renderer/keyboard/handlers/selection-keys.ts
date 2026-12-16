/**
 * Session-list selection keys. They act only while the session list has the
 * keyboard, never from a terminal: Shift+Enter is a newline in several CLIs and
 * Escape must always reach the one that is running.
 */

import { PANE_SESSIONS } from '../../dock-types.js';
import type { KeyHandler } from '../router.js';

export interface SelectionKeyDeps {
  selectedCount: () => number;
  clearSelection: () => void;
  /** Tick or untick the focused row. False when no session row is focused. */
  toggleFocusedRow: () => boolean;
  /** Open the selection in a new grid. False when it cannot (fewer than two). */
  openGrid: () => boolean;
}

export function createSelectionKeyHandlers(deps: SelectionKeyDeps): KeyHandler[] {
  return [{
    id: 'session-selection',
    scope: 'pane',
    claims: (ctx) => ctx.isFocused(PANE_SESSIONS),
    handle: (ctx) => {
      switch (ctx.combo) {
        case 'escape':
          if (deps.selectedCount() === 0) return false;
          deps.clearSelection();
          return true;
        case 'space':
          return deps.toggleFocusedRow();
        case 'shift+enter':
          return deps.openGrid();
        default:
          return false;
      }
    },
  }];
}
