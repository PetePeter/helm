/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSelectionKeyHandlers } from '../../renderer/keyboard/handlers/selection-keys';
import { installKeyRouter, registerKeyHandler, resetKeyHandlers } from '../../renderer/keyboard/router';
import { PANE_SESSIONS, PANE_TERMINAL, type PaneId } from '../../renderer/dock-types';

function setup(focused: PaneId) {
  const calls = { cleared: 0, toggled: 0, opened: 0 };
  let selected = 2;
  let canOpen = true;
  let rowFocused = true;
  for (const handler of createSelectionKeyHandlers({
    selectedCount: () => selected,
    clearSelection: () => { calls.cleared++; selected = 0; },
    toggleFocusedRow: () => { if (rowFocused) calls.toggled++; return rowFocused; },
    openGrid: () => { if (canOpen) calls.opened++; return canOpen; },
  })) registerKeyHandler(handler);
  const uninstall = installKeyRouter({
    getActiveSessionId: () => 's1',
    getFocusedPane: () => focused,
    isPaneVisible: () => true,
    isModalOpen: () => false,
  });
  return {
    calls, uninstall,
    set: (v: { selected?: number; canOpen?: boolean; rowFocused?: boolean }) => {
      if (v.selected !== undefined) selected = v.selected;
      if (v.canOpen !== undefined) canOpen = v.canOpen;
      if (v.rowFocused !== undefined) rowFocused = v.rowFocused;
    },
  };
}

function press(init: KeyboardEventInit & { key: string }): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  window.dispatchEvent(event);
  return event;
}

describe('session-list selection keys', () => {
  beforeEach(() => resetKeyHandlers());
  afterEach(() => resetKeyHandlers());

  it('Esc clears the selection first, and is left alone once there is none', () => {
    const t = setup(PANE_SESSIONS);
    expect(press({ key: 'Escape' }).defaultPrevented).toBe(true);
    expect(t.calls.cleared).toBe(1);
    expect(press({ key: 'Escape' }).defaultPrevented).toBe(false);
    expect(t.calls.cleared).toBe(1);
    t.uninstall();
  });

  it('Space ticks the focused row; Shift+Enter opens the grid', () => {
    const t = setup(PANE_SESSIONS);
    press({ key: ' ' });
    press({ key: 'Enter', shiftKey: true });
    expect(t.calls).toMatchObject({ toggled: 1, opened: 1 });
    t.uninstall();
  });

  it('leaves Shift+Enter and Space alone when the grid cannot open or no row is focused', () => {
    const t = setup(PANE_SESSIONS);
    t.set({ canOpen: false, rowFocused: false });
    expect(press({ key: 'Enter', shiftKey: true }).defaultPrevented).toBe(false);
    expect(press({ key: ' ' }).defaultPrevented).toBe(false);
    t.uninstall();
  });

  it('never acts while a terminal has the keyboard: Esc and Shift+Enter belong to the CLI', () => {
    const t = setup(PANE_TERMINAL);
    expect(press({ key: 'Escape' }).defaultPrevented).toBe(false);
    expect(press({ key: 'Enter', shiftKey: true }).defaultPrevented).toBe(false);
    expect(t.calls).toEqual({ cleared: 0, toggled: 0, opened: 0 });
    t.uninstall();
  });
});
