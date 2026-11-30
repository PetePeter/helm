import { describe, expect, it } from 'vitest';
import { getDockShortcutPane, paneShortcutHint } from '../renderer/dock-shortcuts.js';
import {
  listProfilePanes,
  DOCK_PANES,
  PANE_DRAFT,
  PANE_TODOS,
  PANE_MEMORIES,
  PANE_TERMINAL,
} from '../renderer/dock-types.js';

/** Ctrl+Shift chords other handlers (or Chromium) already own. */
const RESERVED = ['n', 'w', 'r', 'b', 'i'];

const chord = (key: string) => ({ key, ctrlKey: true, metaKey: false, shiftKey: true, altKey: false });

describe('workspace shortcuts', () => {
  it('formats each built-in shortcut from its pane descriptor and avoids reserved keys', () => {
    for (const pane of DOCK_PANES) {
      if (!pane.shortcut) continue;
      expect(paneShortcutHint(pane.id)).toBe(`Ctrl+Shift+${pane.shortcut!.toUpperCase()}`);
      expect(RESERVED).not.toContain(pane.shortcut);
    }
  });

  it('opens the draft pane on Ctrl+Shift+D', () => {
    expect(getDockShortcutPane(chord('D'))).toBe(PANE_DRAFT);
    expect(getDockShortcutPane(chord('K'))).toBe(PANE_TODOS);
    expect(paneShortcutHint(PANE_TODOS)).toBe('Ctrl+Shift+K');
    expect(paneShortcutHint(PANE_DRAFT)).toBe('Ctrl+Shift+D');
  });

  it('gives every pane its own letter', () => {
    const letters = listProfilePanes('main').map(pane => pane.shortcut).filter(Boolean);
    expect(new Set(letters).size).toBe(letters.length);
  });

  it('resolves only panes available to the selected window profile', () => {
    expect(getDockShortcutPane(chord('t'), 'popout')).toBe(PANE_TERMINAL);
    expect(getDockShortcutPane(chord('s'), 'popout')).toBeNull();
  });

  it('matches Ctrl+Shift and Meta+Shift case-insensitively', () => {
    expect(getDockShortcutPane(chord('T'))).toBe(PANE_TERMINAL);
    expect(getDockShortcutPane({ key: 'm', ctrlKey: false, metaKey: true, shiftKey: true, altKey: false })).toBe(PANE_MEMORIES);
  });

  it('does not claim chords with missing or extra modifiers', () => {
    expect(getDockShortcutPane({ key: 'm', ctrlKey: false, metaKey: false, shiftKey: true, altKey: false })).toBeNull();
    expect(getDockShortcutPane({ key: 'm', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })).toBeNull();
    expect(getDockShortcutPane({ key: 'm', ctrlKey: true, metaKey: false, shiftKey: true, altKey: true })).toBeNull();
    expect(getDockShortcutPane(chord('n'))).toBeNull();
  });
});
