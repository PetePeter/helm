import { describe, expect, it } from 'vitest';
import { getDockShortcutPane } from '../renderer/dock-shortcuts.js';
import {
  listDockPanes,
} from '../renderer/dock-types.js';

const chord = (key: string) => ({ key, ctrlKey: true, metaKey: false, shiftKey: true, altKey: false });

describe('workspace shortcuts', () => {
  it('gives every pane its own letter', () => {
    const letters = listDockPanes().map(pane => pane.shortcut).filter(Boolean);
    expect(new Set(letters).size).toBe(letters.length);
  });

  it('does not claim chords with missing or extra modifiers', () => {
    expect(getDockShortcutPane({ key: 'm', ctrlKey: false, metaKey: false, shiftKey: true, altKey: false })).toBeNull();
    expect(getDockShortcutPane({ key: 'm', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })).toBeNull();
    expect(getDockShortcutPane({ key: 'm', ctrlKey: true, metaKey: false, shiftKey: true, altKey: true })).toBeNull();
    expect(getDockShortcutPane(chord('n'))).toBeNull();
  });
});
