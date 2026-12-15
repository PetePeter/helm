/**
 * The grid window's gamepad dispatch: a button press in, a store action or a
 * session binding out.
 *
 * The decisions are `grid-pad.ts`'s (pure) and the state is the grid store's;
 * this is the glue that gates by window focus and applies the result. It is the
 * grid's counterpart of the main window's `useInputRouter.handleButton`, and a
 * focused tile's buttons go through the same CLI-type binding resolver.
 */

import type { useGridStore } from '../stores/grid.js';
import { resolvePadButton, type GridPadAction } from './grid-pad.js';

export interface GridPadDeps {
  grid: ReturnType<typeof useGridStore>;
  /** A placeholder under the cursor: bring its session back from the main window. */
  takeBack(sessionId: string): void;
  /** Run `button` through the session's CLI-type bindings; `scroll` scrolls that session's tile. */
  runBinding(sessionId: string, button: string, scroll: (direction: 'up' | 'down', lines: number) => void): void;
  scroll(sessionId: string, direction: 'up' | 'down', lines: number): void;
  /** End a held binding (hold-to-press keys). */
  releaseBinding(button: string): void;
  /** A dialog (close confirmation, context menu) is open over the grid. */
  modalOpen(): boolean;
}

export function createGridPadHandler(deps: GridPadDeps) {
  const { grid } = deps;

  function apply(action: GridPadAction): void {
    switch (action.type) {
      case 'move': grid.padMove(action.direction); break;
      case 'page': grid.padPage(action.delta); break;
      case 'maximise': grid.padMaximise(); break;
      case 'hide': grid.padHide(); break;
      case 'unfocus': grid.padUnfocus(); break;
      case 'focus': {
        const id = grid.padCursor;
        if (id === null) break;
        // Choosing a tile ends the HUD, whether by letter, click or pad.
        if (grid.hudOpen) grid.closeHud();
        if (grid.inMain.has(id)) deps.takeBack(id);
        else grid.padFocus();
        break;
      }
      case 'binding': {
        const owner = grid.ownerId;
        // The HUD owns the keyboard side while it is up: nothing reaches a terminal.
        if (owner === null || grid.hudOpen) break;
        deps.runBinding(owner, action.button, (direction, lines) => deps.scroll(owner, direction, lines));
        break;
      }
      default: break;
    }
  }

  return {
    /** The poller delivers every press to every window; only the one that owns the pad acts. */
    handleButton(button: string): void {
      if (!grid.padActive || deps.modalOpen()) return;
      apply(resolvePadButton(button, grid.padMode));
    },

    /** A release is never gated: a binding held down must end even if focus moved meanwhile. */
    handleRelease(button: string): void {
      deps.releaseBinding(button);
    },
  };
}
