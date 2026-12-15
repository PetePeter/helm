/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installGridKeyboard, zoomDeltaForKey } from '../../renderer/grid/grid-keyboard';
import type { HudAction } from '../../renderer/grid/grid-hud-keys';
import { installKeyRouter, registerKeyHandler, resetKeyHandlers } from '../../renderer/keyboard/router';
import { createSessionCloseKeyHandler, createWorkspaceKeyHandlers } from '../../renderer/keyboard/handlers/workspace-keys';
import { PANE_TERMINAL } from '../../renderer/dock-types';

/** Real tap tracker, HUD resolution and listeners; the deps only record what the window would do. */
function setup(hudContext = { cols: 3, tileCount: 4, chipCount: 5 }) {
  const log = { hud: false, zooms: [] as number[], chips: [] as number[], actions: [] as HudAction[] };
  const uninstall = installGridKeyboard({
    isHudOpen: () => log.hud,
    hudContext: () => hudContext,
    toggleHud: () => { log.hud = !log.hud; },
    closeHud: () => { log.hud = false; },
    zoom: (d) => log.zooms.push(d),
    toggleChip: (i) => log.chips.push(i),
    onHudAction: (a) => log.actions.push(a),
  });
  return { log, uninstall };
}

function press(init: KeyboardEventInit & { key: string }): KeyboardEvent {
  const down = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, code: init.code ?? '', ...init });
  window.dispatchEvent(down);
  return down;
}
function release(key: string, code = ''): void {
  window.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, cancelable: true, key, code }));
}
const tapCtrl = () => { press({ key: 'Control', ctrlKey: true }); release('Control'); };

describe('grid keyboard', () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => { t = setup(); });
  afterEach(() => { t.uninstall(); });

  it('tapping Ctrl alone opens the HUD and tapping again closes it', () => {
    tapCtrl();
    expect(t.log.hud).toBe(true);
    tapCtrl();
    expect(t.log.hud).toBe(false);
  });

  it('Ctrl+C is a chord: it opens nothing and reaches the terminal untouched', () => {
    press({ key: 'Control', ctrlKey: true });
    const copy = press({ key: 'c', code: 'KeyC', ctrlKey: true });
    release('c');
    release('Control');

    expect(t.log.hud).toBe(false);
    expect(copy.defaultPrevented).toBe(false);
  });

  it('Ctrl+wheel and Ctrl+click are chords too', () => {
    press({ key: 'Control', ctrlKey: true });
    window.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -100, cancelable: true }));
    release('Control');
    expect(t.log.hud).toBe(false);

    press({ key: 'Control', ctrlKey: true });
    window.dispatchEvent(new MouseEvent('mousedown', { ctrlKey: true }));
    release('Control');
    expect(t.log.hud).toBe(false);
  });

  it('outside the HUD plain keys, arrows and Enter all go to the terminal', () => {
    for (const key of ['q', '1', 'ArrowLeft', 'Enter', 'Escape', 'Delete', 'Tab', 'PageUp']) {
      const event = press({ key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key });
      expect(event.defaultPrevented).toBe(false);
    }
    expect(t.log.actions).toEqual([]);
  });

  it('inside the HUD a letter focuses that tile and is not forwarded', () => {
    tapCtrl();
    const event = press({ key: 'a', code: 'KeyA' });
    expect(event.defaultPrevented).toBe(true);
    expect(t.log.actions).toEqual([{ type: 'focus-tile', index: 3 }]);
  });

  it('inside the HUD digits toggle chips, arrows page, + and - zoom', () => {
    tapCtrl();
    press({ key: '2', code: 'Digit2' });
    press({ key: 'ArrowRight', code: 'ArrowRight' });
    press({ key: '+', code: 'Equal', shiftKey: true });
    press({ key: '-', code: 'Minus' });
    expect(t.log.actions).toEqual([
      { type: 'toggle-chip', index: 1 },
      { type: 'page', delta: 1 },
      { type: 'zoom', delta: 1 },
      { type: 'zoom', delta: -1 },
    ]);
  });

  it('inside the HUD Escape closes it, as an action the window can act on', () => {
    tapCtrl();
    press({ key: 'Escape', code: 'Escape' });
    expect(t.log.actions).toEqual([{ type: 'close' }]);
  });

  it('inside the HUD a Ctrl chord is eaten too, so Ctrl+C / Ctrl+V cannot reach the owner\'s PTY', () => {
    tapCtrl();
    const copy = press({ key: 'c', code: 'KeyC', ctrlKey: true });
    const paste = press({ key: 'v', code: 'KeyV', ctrlKey: true });
    const close = press({ key: 'W', code: 'KeyW', ctrlKey: true, shiftKey: true });
    expect([copy.defaultPrevented, paste.defaultPrevented, close.defaultPrevented]).toEqual([true, true, true]);
    expect(t.log.actions).toEqual([]);
  });

  it('the Ctrl key itself stays free inside the HUD so a tap can close it', () => {
    tapCtrl();
    const ctrl = press({ key: 'Control', code: 'ControlLeft', ctrlKey: true });
    expect(ctrl.defaultPrevented).toBe(false);
    release('Control');
    expect(t.log.hud).toBe(false);
  });

  it('a held HUD key does not type into the terminal that just took the keyboard', () => {
    tapCtrl();
    press({ key: 'a', code: 'KeyA' });
    t.log.hud = false;
    const repeat = press({ key: 'a', code: 'KeyA', repeat: true });
    expect(repeat.defaultPrevented).toBe(true);

    release('a', 'KeyA');
    expect(press({ key: 'a', code: 'KeyA' }).defaultPrevented).toBe(false);
  });

  it('inside the HUD the terminal-ish keys do nothing and are eaten', () => {
    tapCtrl();
    for (const key of ['Enter', 'Delete', 'Backspace', 'Home', 'End', 'Tab', 'PageUp', 'PageDown']) {
      const event = press({ key, code: key });
      expect(event.defaultPrevented).toBe(true);
    }
    expect(t.log.actions).toEqual([]);
  });

  it('losing window focus closes the HUD so it cannot be left open', () => {
    tapCtrl();
    window.dispatchEvent(new Event('blur'));
    expect(t.log.hud).toBe(false);
  });

  it('a Ctrl released after the window lost focus does not open the HUD', () => {
    press({ key: 'Control', ctrlKey: true });
    window.dispatchEvent(new Event('blur'));
    release('Control');
    expect(t.log.hud).toBe(false);
  });

  it('zoom chords work with or without the HUD and never reach the terminal', () => {
    const plus = press({ key: '=', code: 'Equal', ctrlKey: true });
    press({ key: '-', code: 'Minus', ctrlKey: true });
    press({ key: '0', code: 'Digit0', ctrlKey: true });
    expect(plus.defaultPrevented).toBe(true);
    expect(t.log.zooms).toEqual([1, -1, 0]);
  });

  it('Ctrl+wheel zooms the grid; a plain wheel is left to the terminal', () => {
    const zoomOut = new WheelEvent('wheel', { ctrlKey: true, deltaY: 100, cancelable: true });
    window.dispatchEvent(zoomOut);
    const scroll = new WheelEvent('wheel', { deltaY: 100, cancelable: true });
    window.dispatchEvent(scroll);
    expect(zoomOut.defaultPrevented).toBe(true);
    expect(scroll.defaultPrevented).toBe(false);
    expect(t.log.zooms).toEqual([-1]);
  });

  it('Ctrl+1..9 toggle chips outside the HUD', () => {
    const event = press({ key: '3', code: 'Digit3', ctrlKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(t.log.chips).toEqual([2]);
  });

  it('Ctrl+Shift+digit and Alt chords are not chip keys', () => {
    press({ key: '3', code: 'Digit3', ctrlKey: true, shiftKey: true });
    expect(t.log.chips).toEqual([]);
  });
});

describe('zoom key mapping', () => {
  it('needs Ctrl and ignores Alt (AltGr is Ctrl+Alt on Windows)', () => {
    expect(zoomDeltaForKey({ key: '=', ctrlKey: false, altKey: false, metaKey: false })).toBeNull();
    expect(zoomDeltaForKey({ key: '=', ctrlKey: true, altKey: true, metaKey: false })).toBeNull();
    expect(zoomDeltaForKey({ key: '-', ctrlKey: true, altKey: false, metaKey: false })).toBe(-1);
  });
});

describe('session close shortcut is the main window\'s handler', () => {
  beforeEach(() => resetKeyHandlers());
  afterEach(() => resetKeyHandlers());

  it('the workspace keys and the grid share one close handler definition', () => {
    const fromWorkspace = createWorkspaceKeyHandlers({
      activatePane: () => {}, cycleSession: () => {}, jumpToSession: () => true, fireChipAction: () => true,
      spawnSession: () => {}, closeActiveSession: () => {},
    }).find(h => h.id === 'session-close')!;
    const fromGrid = createSessionCloseKeyHandler(() => {});
    expect(fromGrid.id).toBe(fromWorkspace.id);
    expect(fromGrid.scope).toBe(fromWorkspace.scope);
    expect(String(fromGrid.handle)).toBe(String(fromWorkspace.handle));
  });

  it('closes the keyboard owner on Ctrl+Shift+W through the router, and only when a tile has the keyboard', () => {
    let owner: string | null = null;
    const closed: Array<string | null> = [];
    registerKeyHandler(createSessionCloseKeyHandler(() => { closed.push(owner); }));
    const uninstall = installKeyRouter({
      getActiveSessionId: () => owner,
      getFocusedPane: () => PANE_TERMINAL,
      isPaneVisible: () => true,
      isModalOpen: () => false,
    });

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'W', ctrlKey: true, shiftKey: true, cancelable: true }));
    expect(closed).toEqual([]);

    owner = 'b';
    const event = new KeyboardEvent('keydown', { key: 'W', ctrlKey: true, shiftKey: true, cancelable: true });
    window.dispatchEvent(event);
    expect(closed).toEqual(['b']);
    expect(event.defaultPrevented).toBe(true);
    uninstall();
  });
});
