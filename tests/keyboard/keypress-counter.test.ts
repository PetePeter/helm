/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createKeypressCounter } from '../../renderer/keyboard/keypress-counter.js';
import { installKeyRouter, resetKeyHandlers } from '../../renderer/keyboard/router.js';
import { PANE_TERMINAL } from '../../renderer/dock-types.js';

afterEach(() => {
  vi.useRealTimers();
  resetKeyHandlers();
  delete (window as unknown as { helm?: unknown }).helm;
});

describe('desktop keypress counting', () => {
  it('counts keydown events, not pasted characters or auto-repeat, and preserves session and slot boundaries', () => {
    vi.useFakeTimers();
    let now = 0;
    let sessionId: string | null = 'a';
    const sent: Array<[string, number, number]> = [];
    const counter = createKeypressCounter((id, count, at) => sent.push([id, count, at]), () => now);
    const uninstall = installKeyRouter({
      getActiveSessionId: () => sessionId,
      getFocusedPane: () => PANE_TERMINAL,
      isPaneVisible: () => true,
      isModalOpen: () => false,
    }, (event, id) => counter.record(id, event));

    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    document.body.dispatchEvent(new KeyboardEvent('paste', { bubbles: true }));
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true }));
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', repeat: true, bubbles: true }));
    sessionId = 'b';
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true }));
    now = 5 * 60_000;
    sessionId = 'a';
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', bubbles: true }));
    vi.advanceTimersByTime(5_000);

    expect(sent).toEqual([['a', 2, 0], ['b', 1, 0], ['a', 1, 5 * 60_000]]);
    uninstall();
  });
});
