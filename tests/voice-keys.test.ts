/**
 * The desktop voice hotkey. The router is keydown-only, so the hotkey is a
 * toggle (press to talk, press again to send) rather than a hold.
 */
// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { createVoiceKeyHandler } from '../renderer/keyboard/handlers/voice-keys';
import { installKeyRouter, registerKeyHandler, resetKeyHandlers } from '../renderer/keyboard/router';
import { PANE_CHAT } from '../renderer/dock-types.js';

describe('voice talk hotkey through the real router', () => {
  let uninstall: (() => void) | null = null;
  afterEach(() => { uninstall?.(); uninstall = null; resetKeyHandlers(); });

  function press(modalOpen: boolean): number {
    let toggles = 0;
    registerKeyHandler(createVoiceKeyHandler(() => { toggles += 1; }));
    uninstall = installKeyRouter({
      getActiveSessionId: () => null,
      getFocusedPane: () => null,
      isPaneVisible: () => false,
      isModalOpen: () => modalOpen,
    });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', ctrlKey: true, shiftKey: true }));
    return toggles;
  }

  it('fires while typing in an editable field', () => {
    let toggles = 0;
    registerKeyHandler(createVoiceKeyHandler(() => { toggles += 1; }));
    uninstall = installKeyRouter({
      getActiveSessionId: () => null,
      getFocusedPane: () => PANE_CHAT,
      isPaneVisible: () => false,
      isModalOpen: () => false,
    });
    document.body.innerHTML = '<textarea></textarea>';
    const field = document.querySelector('textarea')!;
    field.focus();
    field.dispatchEvent(new KeyboardEvent('keydown', {
      key: ' ', code: 'Space', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
    }));

    expect(toggles).toBe(1);
  });

  it('is blocked while a modal owns the keyboard, like the other workspace keys', () => {
    expect(press(true)).toBe(0);
  });
});
