import { describe, expect, it } from 'vitest';
import {
  CtrlTapTracker, resolveHudKey, type HudKeyEvent,
} from '../../renderer/grid/grid-hud-keys';

function key(k: string, code = '', mods: Partial<HudKeyEvent> = {}): HudKeyEvent {
  return { key: k, code, ctrlKey: false, altKey: false, metaKey: false, ...mods };
}

describe('HUD key resolution', () => {
  const ctx = { cols: 3, tileCount: 5, chipCount: 6 };

  it('binds no other action keys: they are swallowed, never forwarded or acted on', () => {
    for (const k of ['Enter', 'Delete', 'Backspace', 'Home', 'End', 'Tab', 'PageUp', 'PageDown', ' ', 'F5']) {
      expect(resolveHudKey(key(k, k), ctx)).toEqual({ type: 'swallow' });
    }
  });
});

describe('tapping Ctrl alone', () => {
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

  it('a pointer move with no Ctrl held does not poison the next tap', () => {
    const tap = new CtrlTapTracker();
    tap.pointer();
    tap.keyDown('Control');
    expect(tap.keyUp('Control')).toBe(true);
  });
});
