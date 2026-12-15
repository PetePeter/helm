/**
 * The grid window's gamepad rules as pure functions.
 *
 * The pad has two modes, told apart by whether a tile holds the keyboard:
 *  - cursor: the D-pad and left stick walk a cursor over the tiles on the page,
 *    A gives the cursor tile the keyboard, LB/RB page, Y maximises, X hides;
 *  - focused: B steps back to the cursor, every other button goes through the
 *    focused session's CLI-type bindings, exactly as it does in the main window.
 *
 * Nothing here creates a session: the main window's LB/RB (spawn) are paging
 * keys here, and a button that means "spawn" in main means nothing in a grid.
 */

export type PadDirection = 'up' | 'down' | 'left' | 'right';
export type PadMode = 'cursor' | 'focused';

export type GridPadAction =
  | { type: 'move'; direction: PadDirection }
  | { type: 'focus' }
  | { type: 'unfocus' }
  | { type: 'page'; delta: 1 | -1 }
  | { type: 'maximise' }
  | { type: 'hide' }
  | { type: 'binding'; button: string }
  | { type: 'none' };

const DIRECTIONS: Readonly<Record<string, PadDirection>> = {
  DPadUp: 'up', DPadDown: 'down', DPadLeft: 'left', DPadRight: 'right',
  LeftStickUp: 'up', LeftStickDown: 'down', LeftStickLeft: 'left', LeftStickRight: 'right',
};

/** The cursor direction a button stands for: D-pad and left stick, as in the main window. */
export function padDirection(button: string): PadDirection | null {
  return DIRECTIONS[button] ?? null;
}

/**
 * What a button does in the grid. `binding` hands the button to the focused
 * session's CLI-type bindings; the connection pseudo-buttons never do anything.
 */
export function resolvePadButton(button: string, mode: PadMode): GridPadAction {
  if (button.startsWith('_')) return { type: 'none' };
  if (mode === 'focused') {
    return button === 'B' ? { type: 'unfocus' } : { type: 'binding', button };
  }
  const direction = padDirection(button);
  if (direction) return { type: 'move', direction };
  switch (button) {
    case 'A': return { type: 'focus' };
    case 'LeftBumper': return { type: 'page', delta: -1 };
    case 'RightBumper': return { type: 'page', delta: 1 };
    case 'Y': return { type: 'maximise' };
    case 'X': return { type: 'hide' };
    default: return { type: 'none' };
  }
}

/**
 * One step of the cursor over the page's tiles, laid out row by row in `cols`
 * columns. It stops at the edges (paging is LB/RB, not a wrap) and lands on the
 * last tile of a short final row when the cell straight below is empty. With no
 * position yet, or none that is on this page, any press places it on the first
 * tile instead of moving it.
 */
export function moveCursor(
  tileIds: readonly string[],
  cols: number,
  current: string | null,
  direction: PadDirection,
): string | null {
  if (tileIds.length === 0) return null;
  const index = current === null ? -1 : tileIds.indexOf(current);
  if (index < 0) return tileIds[0];

  const width = Math.max(1, Math.floor(cols));
  const last = tileIds.length - 1;
  const row = Math.floor(index / width);
  const col = index % width;
  let next = index;
  switch (direction) {
    case 'left': if (col > 0) next = index - 1; break;
    case 'right': if (col < width - 1 && index < last) next = index + 1; break;
    case 'up': if (row > 0) next = index - width; break;
    case 'down':
      if (index + width <= last) next = index + width;
      else if (Math.floor(last / width) > row) next = last;
      break;
  }
  return tileIds[next];
}

/** The cursor after a page flip: the same slot on the new page, or its last tile. Unplaced stays unplaced. */
export function cursorAfterPage(
  before: readonly string[],
  cursor: string | null,
  after: readonly string[],
): string | null {
  if (cursor === null || after.length === 0) return null;
  const slot = Math.max(0, before.indexOf(cursor));
  return after[Math.min(slot, after.length - 1)];
}

/** Where the cursor goes when its tile is hidden: the next tile, else the one before. */
export function cursorAfterHide(tileIds: readonly string[], hidden: string): string | null {
  const index = tileIds.indexOf(hidden);
  if (index < 0) return null;
  return tileIds[index + 1] ?? tileIds[index - 1] ?? null;
}

/**
 * Which window the pad drives. `focusedGridId` is the grid window that has OS
 * focus (null when none does, including when another application has it);
 * `windowGridId` is the asking window's own grid id (null for the main window).
 * Chromium hands pad data to every visible window, so each window asks this
 * before acting and exactly one says yes.
 */
export function ownsPad(focusedGridId: number | null, windowGridId: number | null): boolean {
  return focusedGridId === windowGridId;
}
