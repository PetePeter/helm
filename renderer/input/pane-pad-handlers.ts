/**
 * Per-pane gamepad handlers for dock panes whose layout is not a flat list.
 *
 * The input router's generic pane path walks `.focusable` in DOM order. A pane
 * with a 2D layout registers a handler here; the router asks it first and
 * falls back to the linear walk for any button it declines. One registry for
 * every pane, so there is still a single pane-input path.
 */

import type { PaneId } from '../dock-types.js';

/** Returns true when the pane ate the button. */
export type PanePadHandler = (button: string) => boolean;

const handlers = new Map<PaneId, PanePadHandler>();

/** Returns the unregister function; call it on unmount. */
export function registerPanePadHandler(paneId: PaneId, handler: PanePadHandler): () => void {
  handlers.set(paneId, handler);
  return () => { if (handlers.get(paneId) === handler) handlers.delete(paneId); };
}

export function getPanePadHandler(paneId: PaneId): PanePadHandler | undefined {
  return handlers.get(paneId);
}
