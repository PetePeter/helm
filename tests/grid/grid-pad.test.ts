import { describe, expect, it } from 'vitest';
import {
  cursorAfterHide, cursorAfterPage, moveCursor, ownsPad, resolvePadButton,
} from '../../renderer/grid/grid-pad';

/** 3 columns, 5 tiles: a full row and a short second row.
 *    a b c
 *    d e
 */
const FIVE = ['a', 'b', 'c', 'd', 'e'];

describe('moveCursor', () => {
  it('places it on the first tile when its tile is not on this page any more', () => {
    expect(moveCursor(FIVE, 3, 'zzz', 'right')).toBe('a');
  });

  it('stops at the edges instead of wrapping or spilling into the next row', () => {
    expect(moveCursor(FIVE, 3, 'a', 'left')).toBe('a');
    expect(moveCursor(FIVE, 3, 'c', 'right')).toBe('c');
    expect(moveCursor(FIVE, 3, 'a', 'up')).toBe('a');
    expect(moveCursor(FIVE, 3, 'd', 'down')).toBe('d');
  });

  it('goes down to the last tile of a short row when the column below is empty', () => {
    // c is in column 2, the second row only reaches column 1.
    expect(moveCursor(FIVE, 3, 'c', 'down')).toBe('e');
  });
});

describe('cursorAfterPage', () => {
  it('clamps to the last tile when the new page is shorter', () => {
    expect(cursorAfterPage(['a', 'b', 'c', 'd'], 'd', ['e', 'f'])).toBe('f');
  });
});

describe('cursorAfterHide', () => {
  it('moves on to the next tile, or the previous one at the end of the page', () => {
    expect(cursorAfterHide(['a', 'b', 'c'], 'b')).toBe('c');
    expect(cursorAfterHide(['a', 'b', 'c'], 'c')).toBe('b');
  });
});

describe('resolvePadButton', () => {
  it('in cursor mode A focuses, LB/RB page, Y maximises, X hides', () => {
    expect(resolvePadButton('A', 'cursor')).toEqual({ type: 'focus' });
    expect(resolvePadButton('LeftBumper', 'cursor')).toEqual({ type: 'page', delta: -1 });
    expect(resolvePadButton('RightBumper', 'cursor')).toEqual({ type: 'page', delta: 1 });
    expect(resolvePadButton('Y', 'cursor')).toEqual({ type: 'maximise' });
    expect(resolvePadButton('X', 'cursor')).toEqual({ type: 'hide' });
  });

  it('in focused mode B steps back to the cursor and every other button is the session\'s binding', () => {
    expect(resolvePadButton('B', 'focused')).toEqual({ type: 'unfocus' });
    for (const button of ['A', 'X', 'Y', 'LeftBumper', 'RightBumper', 'DPadUp', 'LeftStickDown', 'RightStickUp', 'LeftTrigger']) {
      expect(resolvePadButton(button, 'focused')).toEqual({ type: 'binding', button });
    }
  });
});

describe('ownsPad (which window the pad drives)', () => {
  it('exactly one window owns the pad whatever the focus', () => {
    const windows: Array<number | null> = [null, 1, 2, 3];
    for (const focused of [null, 1, 2, 3]) {
      expect(windows.filter(w => ownsPad(focused, w))).toHaveLength(1);
    }
  });
});
