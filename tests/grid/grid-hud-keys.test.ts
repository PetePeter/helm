import { describe, expect, it } from 'vitest';
import {
  CtrlTapTracker, hudKeyMap, labelForCode, resolveHudKey, tileIndexForCode, tileKeyCode, type HudKeyEvent,
} from '../../renderer/grid/grid-hud-keys';

function key(k: string, code = '', mods: Partial<HudKeyEvent> = {}): HudKeyEvent {
  return { key: k, code, ctrlKey: false, altKey: false, metaKey: false, ...mods };
}
const letter = (ch: string) => key(ch.toLowerCase(), `Key${ch.toUpperCase()}`);

describe('tile letters follow the keyboard shape of the grid columns', () => {
  it('maps a 3-column grid onto QWE / ASD / ZXC', () => {
    const codes = Array.from({ length: 9 }, (_, i) => tileKeyCode(i, 3));
    expect(codes.map(c => labelForCode(c))).toEqual(['Q', 'W', 'E', 'A', 'S', 'D', 'Z', 'X', 'C']);
  });

  it('maps a 4-column grid onto QWER / ASDF / ZXCV and a 2-column grid onto QW / AS', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7].map(i => labelForCode(tileKeyCode(i, 4)))).toEqual(['Q', 'W', 'E', 'R', 'A', 'S', 'D', 'F']);
    expect([0, 1, 2, 3].map(i => labelForCode(tileKeyCode(i, 2)))).toEqual(['Q', 'W', 'A', 'S']);
  });

  it('has no letter past the third row or the tenth column', () => {
    expect(tileKeyCode(8, 3)).toBe('KeyC');
    expect(tileKeyCode(9, 3)).toBeNull();
    expect(tileKeyCode(12, 3)).toBeNull();
    expect(tileKeyCode(10, 11)).toBeNull();
  });

  it('only the first `cols` letters of each row address a tile', () => {
    expect(tileIndexForCode('KeyA', 3)).toBe(3);
    expect(tileIndexForCode('KeyD', 3)).toBe(5);
    expect(tileIndexForCode('KeyF', 3)).toBe(-1);
    expect(tileIndexForCode('Digit1', 3)).toBe(-1);
  });

  it('shows the layout-printed letter for the same physical key', () => {
    const azerty = new Map([['KeyQ', 'a'], ['KeyW', 'z']]);
    expect(labelForCode('KeyQ', azerty)).toBe('A');
    expect(labelForCode('KeyE', azerty)).toBe('E');
  });
});

describe('HUD keyboard map', () => {
  it('lights exactly the keys that address a tile on this page', () => {
    const map = hudKeyMap(3, 5);
    const lit = map.map(row => row.filter(k => k.used).map(k => k.label).join(''));
    expect(lit).toEqual(['QWE', 'AS', '']);
  });

  it('is wider than the grid so it still reads as a keyboard', () => {
    expect(hudKeyMap(2, 4)[0]).toHaveLength(6);
    expect(hudKeyMap(10, 10)[0]).toHaveLength(10);
  });
});

describe('HUD key resolution', () => {
  const ctx = { cols: 3, tileCount: 5, chipCount: 6 };

  it('focuses the tile whose letter was pressed', () => {
    expect(resolveHudKey(letter('Q'), ctx)).toEqual({ type: 'focus-tile', index: 0 });
    expect(resolveHudKey(letter('S'), ctx)).toEqual({ type: 'focus-tile', index: 4 });
  });

  it('ignores letters for tiles that are not on this page', () => {
    expect(resolveHudKey(letter('D'), ctx)).toEqual({ type: 'swallow' });
    expect(resolveHudKey(letter('Z'), ctx)).toEqual({ type: 'swallow' });
  });

  it('toggles chips with 1-9 and ignores digits past the last chip', () => {
    expect(resolveHudKey(key('1', 'Digit1'), ctx)).toEqual({ type: 'toggle-chip', index: 0 });
    expect(resolveHudKey(key('6', 'Digit6'), ctx)).toEqual({ type: 'toggle-chip', index: 5 });
    expect(resolveHudKey(key('7', 'Digit7'), ctx)).toEqual({ type: 'swallow' });
    expect(resolveHudKey(key('0', 'Digit0'), ctx)).toEqual({ type: 'swallow' });
  });

  it('pages with the arrows and zooms with + and -', () => {
    expect(resolveHudKey(key('ArrowLeft'), ctx)).toEqual({ type: 'page', delta: -1 });
    expect(resolveHudKey(key('ArrowRight'), ctx)).toEqual({ type: 'page', delta: 1 });
    expect(resolveHudKey(key('=', 'Equal'), ctx)).toEqual({ type: 'zoom', delta: 1 });
    expect(resolveHudKey(key('+', 'Equal'), ctx)).toEqual({ type: 'zoom', delta: 1 });
    expect(resolveHudKey(key('-', 'Minus'), ctx)).toEqual({ type: 'zoom', delta: -1 });
  });

  it('closes on Escape', () => {
    expect(resolveHudKey(key('Escape', 'Escape'), ctx)).toEqual({ type: 'close' });
  });

  it('binds no other action keys: they are swallowed, never forwarded or acted on', () => {
    for (const k of ['Enter', 'Delete', 'Backspace', 'Home', 'End', 'Tab', 'PageUp', 'PageDown', ' ', 'F5']) {
      expect(resolveHudKey(key(k, k), ctx)).toEqual({ type: 'swallow' });
    }
  });

  it('leaves chords alone for the zoom chords and the app', () => {
    expect(resolveHudKey(key('c', 'KeyC', { ctrlKey: true }), ctx)).toEqual({ type: 'pass' });
    expect(resolveHudKey(key('s', 'KeyS', { altKey: true }), ctx)).toEqual({ type: 'pass' });
  });
});

describe('tapping Ctrl alone', () => {
  it('opens on a clean press and release', () => {
    const tap = new CtrlTapTracker();
    tap.keyDown('Control');
    expect(tap.keyUp('Control')).toBe(true);
  });

  it('is a chord, not a tap, when any key is pressed in between', () => {
    const tap = new CtrlTapTracker();
    tap.keyDown('Control');
    tap.keyDown('c');
    expect(tap.keyUp('Control')).toBe(false);
  });

  it('treats Ctrl+click and Ctrl+wheel as chords', () => {
    const tap = new CtrlTapTracker();
    tap.keyDown('Control');
    tap.pointer();
    expect(tap.keyUp('Control')).toBe(false);
  });

  it('is not fooled by key auto-repeat of a held Ctrl', () => {
    const tap = new CtrlTapTracker();
    tap.keyDown('Control');
    tap.keyDown('Control', true);
    expect(tap.keyUp('Control')).toBe(true);
  });

  it('starts clean after a chord', () => {
    const tap = new CtrlTapTracker();
    tap.keyDown('Control');
    tap.keyDown('v');
    tap.keyUp('Control');
    tap.keyDown('Control');
    expect(tap.keyUp('Control')).toBe(true);
  });

  it('ignores a Control release it never saw go down, and a reset (window blur) disarms it', () => {
    const tap = new CtrlTapTracker();
    expect(tap.keyUp('Control')).toBe(false);
    tap.keyDown('Control');
    tap.reset();
    expect(tap.keyUp('Control')).toBe(false);
  });

  it('does not count other key releases as a tap', () => {
    const tap = new CtrlTapTracker();
    tap.keyDown('Control');
    expect(tap.keyUp('Shift')).toBe(false);
  });

  it('a pointer move with no Ctrl held does not poison the next tap', () => {
    const tap = new CtrlTapTracker();
    tap.pointer();
    tap.keyDown('Control');
    expect(tap.keyUp('Control')).toBe(true);
  });
});
