import { describe, expect, it } from 'vitest';
import {
  cursorAfterHide, cursorAfterPage, moveCursor, ownsPad, padDirection, resolvePadButton,
} from '../../renderer/grid/grid-pad';

/** 3 columns, 5 tiles: a full row and a short second row.
 *    a b c
 *    d e
 */
const FIVE = ['a', 'b', 'c', 'd', 'e'];

describe('padDirection', () => {
  it('reads the D-pad and the left stick alike, and nothing else', () => {
    expect(padDirection('DPadUp')).toBe('up');
    expect(padDirection('LeftStickLeft')).toBe('left');
    expect(padDirection('DPadRight')).toBe('right');
    expect(padDirection('LeftStickDown')).toBe('down');
    expect(padDirection('RightStickUp')).toBeNull();
    expect(padDirection('A')).toBeNull();
  });
});

describe('moveCursor', () => {
  it('places the cursor on the first tile when it has no position yet, whichever way is pressed', () => {
    expect(moveCursor(FIVE, 3, null, 'down')).toBe('a');
    expect(moveCursor(FIVE, 3, null, 'left')).toBe('a');
  });

  it('places it on the first tile when its tile is not on this page any more', () => {
    expect(moveCursor(FIVE, 3, 'zzz', 'right')).toBe('a');
  });

  it('steps along a row and down a column', () => {
    expect(moveCursor(FIVE, 3, 'a', 'right')).toBe('b');
    expect(moveCursor(FIVE, 3, 'b', 'left')).toBe('a');
    expect(moveCursor(FIVE, 3, 'b', 'down')).toBe('e');
    expect(moveCursor(FIVE, 3, 'e', 'up')).toBe('b');
  });

  it('stops at the edges instead of wrapping or spilling into the next row', () => {
    expect(moveCursor(FIVE, 3, 'a', 'left')).toBe('a');
    expect(moveCursor(FIVE, 3, 'c', 'right')).toBe('c');
    expect(moveCursor(FIVE, 3, 'a', 'up')).toBe('a');
    expect(moveCursor(FIVE, 3, 'd', 'down')).toBe('d');
  });

  it('does not walk off the end of a short last row', () => {
    expect(moveCursor(FIVE, 3, 'e', 'right')).toBe('e');
  });

  it('goes down to the last tile of a short row when the column below is empty', () => {
    // c is in column 2, the second row only reaches column 1.
    expect(moveCursor(FIVE, 3, 'c', 'down')).toBe('e');
  });

  it('is a no-op with a single column or a single tile', () => {
    expect(moveCursor(['x'], 1, 'x', 'down')).toBe('x');
    expect(moveCursor(['x', 'y'], 1, 'x', 'right')).toBe('x');
    expect(moveCursor(['x', 'y'], 1, 'x', 'down')).toBe('y');
  });

  it('has nowhere to go on an empty page', () => {
    expect(moveCursor([], 2, 'a', 'down')).toBeNull();
  });

  it('survives a nonsense column count', () => {
    expect(moveCursor(['a', 'b'], 0, 'a', 'down')).toBe('b');
  });
});

describe('cursorAfterPage', () => {
  it('keeps the same slot on the new page', () => {
    expect(cursorAfterPage(['a', 'b', 'c', 'd'], 'c', ['e', 'f', 'g', 'h'])).toBe('g');
  });

  it('clamps to the last tile when the new page is shorter', () => {
    expect(cursorAfterPage(['a', 'b', 'c', 'd'], 'd', ['e', 'f'])).toBe('f');
  });

  it('leaves a cursor that was never placed unplaced', () => {
    expect(cursorAfterPage(['a', 'b'], null, ['c', 'd'])).toBeNull();
  });

  it('has no cursor on an empty page', () => {
    expect(cursorAfterPage(['a'], 'a', [])).toBeNull();
  });
});

describe('cursorAfterHide', () => {
  it('moves on to the next tile, or the previous one at the end of the page', () => {
    expect(cursorAfterHide(['a', 'b', 'c'], 'b')).toBe('c');
    expect(cursorAfterHide(['a', 'b', 'c'], 'c')).toBe('b');
  });

  it('has nowhere to go when it was the only tile', () => {
    expect(cursorAfterHide(['a'], 'a')).toBeNull();
  });
});

describe('resolvePadButton', () => {
  it('in cursor mode the D-pad and left stick move the cursor', () => {
    expect(resolvePadButton('DPadDown', 'cursor')).toEqual({ type: 'move', direction: 'down' });
    expect(resolvePadButton('LeftStickLeft', 'cursor')).toEqual({ type: 'move', direction: 'left' });
  });

  it('in cursor mode A focuses, LB/RB page, Y maximises, X hides', () => {
    expect(resolvePadButton('A', 'cursor')).toEqual({ type: 'focus' });
    expect(resolvePadButton('LeftBumper', 'cursor')).toEqual({ type: 'page', delta: -1 });
    expect(resolvePadButton('RightBumper', 'cursor')).toEqual({ type: 'page', delta: 1 });
    expect(resolvePadButton('Y', 'cursor')).toEqual({ type: 'maximise' });
    expect(resolvePadButton('X', 'cursor')).toEqual({ type: 'hide' });
  });

  it('in cursor mode everything else does nothing, including the spawn triggers', () => {
    for (const button of ['B', 'LeftTrigger', 'RightTrigger', 'Back', 'Sandwich', 'RightStickUp', 'LeftStick']) {
      expect(resolvePadButton(button, 'cursor')).toEqual({ type: 'none' });
    }
  });

  it('in focused mode B steps back to the cursor and every other button is the session\'s binding', () => {
    expect(resolvePadButton('B', 'focused')).toEqual({ type: 'unfocus' });
    for (const button of ['A', 'X', 'Y', 'LeftBumper', 'RightBumper', 'DPadUp', 'LeftStickDown', 'RightStickUp', 'LeftTrigger']) {
      expect(resolvePadButton(button, 'focused')).toEqual({ type: 'binding', button });
    }
  });

  it('ignores the connection pseudo-buttons in both modes', () => {
    expect(resolvePadButton('_connected', 'cursor')).toEqual({ type: 'none' });
    expect(resolvePadButton('_disconnected', 'focused')).toEqual({ type: 'none' });
  });
});

describe('ownsPad (which window the pad drives)', () => {
  it('the main window has it when no grid window is focused, including when another app is', () => {
    expect(ownsPad(null, null)).toBe(true);
  });

  it('a focused grid window takes it from main', () => {
    expect(ownsPad(2, null)).toBe(false);
    expect(ownsPad(2, 2)).toBe(true);
  });

  it('only the focused grid has it, never a sibling grid, and a grid never has it while main is focused', () => {
    expect(ownsPad(2, 1)).toBe(false);
    expect(ownsPad(null, 1)).toBe(false);
  });

  it('exactly one window owns the pad whatever the focus', () => {
    const windows: Array<number | null> = [null, 1, 2, 3];
    for (const focused of [null, 1, 2, 3]) {
      expect(windows.filter(w => ownsPad(focused, w))).toHaveLength(1);
    }
  });
});
