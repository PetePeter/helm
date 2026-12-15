import type { GridMonitorPrefs } from '../types/grid.js';

/**
 * Pure helpers for where a grid window opens. Kept free of `electron.screen` so
 * the placement rules are testable; the IPC edge passes plain display records in.
 */

export interface Rect { x: number; y: number; width: number; height: number }

export interface DisplayLike {
  id: number;
  bounds: Rect;
  workArea: Rect;
  size: { width: number; height: number };
  scaleFactor: number;
}

/** Monitors are told apart by resolution and scale: a grid remembers a monitor class, not a cable. */
export function monitorKey(display: Pick<DisplayLike, 'size' | 'scaleFactor'>): string {
  return `${display.size.width}x${display.size.height}@${Math.round(display.scaleFactor * 100)}`;
}

const MIN_WIDTH = 640;
const MIN_HEIGHT = 440;

/**
 * Saved bounds, if they still sit on this monitor's work area; otherwise a
 * centred window covering most of it. A saved rectangle from another monitor
 * layout is not trusted: a window parked off-screen is unreachable.
 */
export function resolveGridBounds(saved: GridMonitorPrefs['bounds'] | undefined, workArea: Rect): Rect {
  if (saved && isMostlyInside(saved, workArea)) {
    return {
      x: saved.x,
      y: saved.y,
      width: Math.max(MIN_WIDTH, saved.width),
      height: Math.max(MIN_HEIGHT, saved.height),
    };
  }
  const width = Math.max(MIN_WIDTH, Math.round(workArea.width * 0.85));
  const height = Math.max(MIN_HEIGHT, Math.round(workArea.height * 0.85));
  return {
    x: workArea.x + Math.round((workArea.width - width) / 2),
    y: workArea.y + Math.round((workArea.height - height) / 2),
    width,
    height,
  };
}

function isMostlyInside(rect: Rect, area: Rect): boolean {
  const overlapW = Math.min(rect.x + rect.width, area.x + area.width) - Math.max(rect.x, area.x);
  const overlapH = Math.min(rect.y + rect.height, area.y + area.height) - Math.max(rect.y, area.y);
  return overlapW >= Math.min(rect.width, 200) && overlapH >= Math.min(rect.height, 150);
}

/**
 * Which monitor a new grid opens on: the second monitor when there is one, else
 * the main window's. Keeps the grid beside the dock instead of on top of it.
 */
export function pickGridDisplay<T extends Pick<DisplayLike, 'id'>>(displays: readonly T[], mainDisplayId: number | undefined): T {
  return displays.find(display => display.id !== mainDisplayId) ?? displays.find(display => display.id === mainDisplayId) ?? displays[0];
}
