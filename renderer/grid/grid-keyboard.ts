/**
 * The grid window's own keyboard rules, as one capture-phase listener set.
 *
 * Outside the HUD almost nothing is bound: every key, Ctrl chords included,
 * belongs to the focused terminal. The only exceptions are the zoom chords
 * (Ctrl+wheel, Ctrl+plus/minus/0), Ctrl+1..9 for the chips, and Ctrl+Shift+W
 * (the router's session-close handler, shared with the main window). Tapping
 * Ctrl alone toggles the HUD; while it is up its keys are the HUD's and nothing
 * reaches the terminal.
 */

import { CtrlTapTracker, resolveHudKey, type HudAction, type HudContext } from './grid-hud-keys.js';

export interface GridKeyboardDeps {
  isHudOpen(): boolean;
  hudContext(): HudContext;
  toggleHud(): void;
  closeHud(): void;
  /** `1`/`-1` step the font; `0` resets it. */
  zoom(delta: 1 | -1 | 0): void;
  /** Ctrl+1..9 outside the HUD. */
  toggleChip(index: number): void;
  /** A HUD key resolved to an action (focus a tile, toggle a chip, page, zoom). */
  onHudAction(action: HudAction): void;
}

export function zoomDeltaForKey(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'altKey' | 'metaKey'>): 1 | -1 | 0 | null {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return null;
  switch (event.key) {
    case '=':
    case '+': return 1;
    case '-':
    case '_': return -1;
    case '0': return 0;
    default: return null;
  }
}

function isModifierKey(key: string): boolean {
  return key === 'Control' || key === 'Shift' || key === 'Alt' || key === 'Meta' || key === 'AltGraph';
}

export function installGridKeyboard(deps: GridKeyboardDeps, target: Window = window): () => void {
  const tap = new CtrlTapTracker();
  /**
   * Keys the HUD acted on that are still held. Their auto-repeat must not reach
   * the terminal that just took the keyboard as typed characters.
   */
  const heldHudKeys = new Set<string>();

  const swallow = (event: Event): void => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    tap.keyDown(event.key, event.repeat);

    const zoom = zoomDeltaForKey(event);
    if (zoom !== null) {
      swallow(event);
      if (!event.repeat || zoom !== 0) deps.zoom(zoom);
      return;
    }

    if (!deps.isHudOpen()) {
      if (heldHudKeys.has(event.code)) { swallow(event); return; }
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && /^[1-9]$/.test(event.key)) {
        swallow(event);
        deps.toggleChip(Number(event.key) - 1);
      }
      return;
    }

    // Every key is eaten while the HUD is up, chords included: the HUD owns the keyboard
    // and a Ctrl+C or Ctrl+V must not slip through to the owner's PTY. The zoom chords
    // were handled above. The modifier keys themselves stay free so a Ctrl tap can close it.
    const action = resolveHudKey(event, deps.hudContext());
    if (action.type === 'pass') {
      if (!isModifierKey(event.key)) swallow(event);
      return;
    }
    swallow(event);
    heldHudKeys.add(event.code);
    if (action.type === 'swallow') return;
    deps.onHudAction(action);
  };

  const onKeyUp = (event: KeyboardEvent): void => {
    heldHudKeys.delete(event.code);
    if (tap.keyUp(event.key)) deps.toggleHud();
  };

  const onPointer = (): void => tap.pointer();

  const onWheel = (event: WheelEvent): void => {
    tap.pointer();
    if (!event.ctrlKey) return;
    // Ctrl+wheel is page zoom to Chromium; here it is grid zoom, and only here.
    swallow(event);
    if (event.deltaY !== 0) deps.zoom(event.deltaY < 0 ? 1 : -1);
  };

  const onBlur = (): void => {
    tap.reset();
    heldHudKeys.clear();
    if (deps.isHudOpen()) deps.closeHud();
  };

  target.addEventListener('keydown', onKeyDown, true);
  target.addEventListener('keyup', onKeyUp, true);
  target.addEventListener('mousedown', onPointer, true);
  target.addEventListener('click', onPointer, true);
  target.addEventListener('wheel', onWheel, { capture: true, passive: false });
  target.addEventListener('blur', onBlur);
  return () => {
    target.removeEventListener('keydown', onKeyDown, true);
    target.removeEventListener('keyup', onKeyUp, true);
    target.removeEventListener('mousedown', onPointer, true);
    target.removeEventListener('click', onPointer, true);
    target.removeEventListener('wheel', onWheel, { capture: true } as EventListenerOptions);
    target.removeEventListener('blur', onBlur);
  };
}
