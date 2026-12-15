/**
 * Which grid window has OS focus, as main reports it.
 *
 * Chromium hands the Browser Gamepad API to every visible window, so the main
 * window and each grid would all act on one button press. Main's
 * `GridPadFocusTracker` is the single source of who is focused; each renderer
 * keeps the last value here and asks `ownsPad` before acting on the pad.
 * Module state rather than a store field because the main window (which has no
 * grid store) needs it too.
 */

import { ref } from 'vue';
import { ownsPad } from './grid-pad.js';

/** The focused grid window's id; null when none is (main or another application has focus). */
export const padFocusedGridId = ref<number | null>(null);

export function setPadFocusedGridId(gridId: number | null): void {
  padFocusedGridId.value = gridId;
}

/** The main window drives the pad unless a grid window has focus. */
export function mainOwnsPad(): boolean {
  return ownsPad(padFocusedGridId.value, null);
}
