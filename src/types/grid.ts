/**
 * Grid window types shared by the main process and the renderers.
 *
 * A grid is a plain OS window that shows several sessions' terminals as tiles.
 * A session is shown in exactly ONE place: the main window, or one tile of one
 * grid. The grid keeps a *placeholder* tile for a member that was pulled back
 * to the main window, so the user can take it back or drop the tile.
 */

/** One grid window's membership, in tile order. */
export interface GridInfo {
  /** Stable for the life of the window; shown as "Grid N". */
  id: number;
  /** Display name, e.g. "Grid 1". */
  name: string;
  /** Every session this grid was opened with and still keeps, in tile order. */
  sessionIds: string[];
  /** The members currently shown in the main window (their tile is a placeholder). */
  inMain: string[];
}

/** Everything the renderers need to know about where sessions live. */
export interface GridSnapshot {
  grids: GridInfo[];
}

export type SessionPlacement =
  | { kind: 'main' }
  | { kind: 'grid'; gridId: number };

/** What the sender window of a `grid:*` call needs to bootstrap itself. */
export interface GridWindowInfo {
  id: number;
  name: string;
  /** Last terminal font size used on this window's monitor, or null for the default. */
  font: number | null;
}

/** Per-monitor memory for grid windows, stored under the user config dir. */
export interface GridMonitorPrefs {
  bounds?: { x: number; y: number; width: number; height: number };
  /** Grid terminal font size in px (Ctrl+wheel / Ctrl+plus / Ctrl+minus). */
  font?: number;
}

export const EMPTY_GRID_SNAPSHOT: GridSnapshot = Object.freeze({ grids: [] }) as GridSnapshot;

export const DEFAULT_GRID_FONT = 14;
export const MIN_GRID_FONT = 8;
export const MAX_GRID_FONT = 24;

/** One clamp for both ends: the renderer zooms with it, main persists through it. */
export function clampGridFont(font: unknown): number {
  const n = typeof font === 'number' && Number.isFinite(font) ? Math.round(font) : DEFAULT_GRID_FONT;
  return Math.max(MIN_GRID_FONT, Math.min(MAX_GRID_FONT, n));
}
