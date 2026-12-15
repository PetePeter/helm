/**
 * The grid window's shortcut HUD: which keys do what while it is open, and how
 * a tap of Ctrl (and nothing else) is told from a Ctrl chord.
 *
 * The HUD is deliberately small. Anything a terminal might need while typing
 * (Enter, Delete, Backspace, Home, End, Tab, PageUp/PageDown) is NOT bound here,
 * and while the HUD is up those keys are swallowed rather than forwarded, so a
 * stray press can neither act on a tile nor reach a CLI.
 */

/** Physical key rows the tile letters follow. Position, not printed letter, so other layouts keep the shape. */
const LETTER_ROWS = [
  ['KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY', 'KeyU', 'KeyI', 'KeyO', 'KeyP'],
  ['KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG', 'KeyH', 'KeyJ', 'KeyK', 'KeyL'],
  ['KeyZ', 'KeyX', 'KeyC', 'KeyV', 'KeyB', 'KeyN', 'KeyM'],
] as const;

/** The key code that focuses tile `index` in a grid `cols` wide, or null past row 3 / column 10. */
export function tileKeyCode(index: number, cols: number): string | null {
  if (cols < 1 || index < 0) return null;
  const row = Math.floor(index / cols);
  const col = index % cols;
  return LETTER_ROWS[row]?.[col] ?? null;
}

/** Position of a key code in the grid shape for `cols` columns, or -1 when the code is no tile key. */
export function tileIndexForCode(code: string, cols: number): number {
  for (let row = 0; row < LETTER_ROWS.length; row++) {
    const col = LETTER_ROWS[row].indexOf(code as never);
    if (col >= 0) return col < cols ? row * cols + col : -1;
  }
  return -1;
}

export interface HudKeyMapKey { label: string; used: boolean }

/**
 * The keyboard-shaped map the HUD draws: three staggered rows, with the keys that
 * address a tile on this page lit. Wider than the grid so the shape reads as a keyboard.
 */
export function hudKeyMap(cols: number, tileCount: number, layout?: ReadonlyMap<string, string>): HudKeyMapKey[][] {
  const width = Math.min(10, Math.max(cols + 3, 6));
  return LETTER_ROWS.map((row, r) => row.slice(0, width).map((code, c) => ({
    label: labelForCode(code, layout)!,
    used: c < cols && r * cols + c < tileCount,
  })));
}

/** Printed letter for a key code under the user's layout, falling back to the QWERTY label. */
export function labelForCode(code: string | null, layout?: ReadonlyMap<string, string>): string | null {
  if (!code) return null;
  return (layout?.get(code) ?? code.replace(/^Key/, '')).toUpperCase();
}

export interface HudKeyEvent {
  key: string;
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

export interface HudContext {
  cols: number;
  /** Tiles on the current page, in order. */
  tileCount: number;
  chipCount: number;
}

export type HudAction =
  | { type: 'close' }
  | { type: 'focus-tile'; index: number }
  | { type: 'toggle-chip'; index: number }
  | { type: 'page'; delta: 1 | -1 }
  | { type: 'zoom'; delta: 1 | -1 }
  /** A key the HUD owns but that does nothing here. Eaten so it cannot reach the terminal. */
  | { type: 'swallow' }
  /** A chord (Ctrl/Alt/Meta held): not the HUD's, left for the zoom chords and the app. */
  | { type: 'pass' };

const DIGIT = /^[1-9]$/;

export function resolveHudKey(event: HudKeyEvent, ctx: HudContext): HudAction {
  if (event.ctrlKey || event.altKey || event.metaKey) return { type: 'pass' };

  if (event.key === 'Escape') return { type: 'close' };

  if (DIGIT.test(event.key)) {
    const index = Number(event.key) - 1;
    return index < ctx.chipCount ? { type: 'toggle-chip', index } : { type: 'swallow' };
  }

  switch (event.key) {
    case 'ArrowLeft':
    case 'ArrowUp':
      return { type: 'page', delta: -1 };
    case 'ArrowRight':
    case 'ArrowDown':
      return { type: 'page', delta: 1 };
    case '+':
    case '=':
      return { type: 'zoom', delta: 1 };
    case '-':
    case '_':
      return { type: 'zoom', delta: -1 };
  }

  const tile = tileIndexForCode(event.code, ctx.cols);
  if (tile >= 0 && tile < ctx.tileCount) return { type: 'focus-tile', index: tile };
  return { type: 'swallow' };
}

/**
 * Tells a tap of Ctrl from a chord.
 *
 * A tap is Ctrl down and up with nothing in between: no other key, no click, no
 * wheel. Ctrl+C, Ctrl+click and Ctrl+wheel are chords and must never open the
 * HUD. Feed it every keydown/keyup plus any pointer activity; losing window
 * focus resets it so a Ctrl released elsewhere cannot leave it armed.
 */
export class CtrlTapTracker {
  private down = false;
  private dirty = false;

  keyDown(key: string, repeat = false): void {
    if (key === 'Control') {
      if (!repeat) { this.down = true; this.dirty = false; }
      return;
    }
    if (this.down) this.dirty = true;
  }

  /** Pointer or wheel activity while Ctrl is held makes it a chord. */
  pointer(): void {
    if (this.down) this.dirty = true;
  }

  /** True when this Control release completes a clean tap. */
  keyUp(key: string): boolean {
    if (key !== 'Control') return false;
    const tapped = this.down && !this.dirty;
    this.down = false;
    this.dirty = false;
    return tapped;
  }

  reset(): void {
    this.down = false;
    this.dirty = false;
  }
}
