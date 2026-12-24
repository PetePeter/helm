/**
 * Unit tests for the combo normalizer.
 *
 * Pure — the router's only vocabulary for "which key was pressed". Every
 * handler matches against these strings, so ambiguity here is ambiguity
 * everywhere.
 */

import { describe, expect, it } from 'vitest';
import { digitSlot, toCombo } from '../../renderer/keyboard/key-combo.js';

type ComboEvent = Parameters<typeof toCombo>[0];

function makeEvent(over: Partial<ComboEvent> = {}): ComboEvent {
  return { key: 'a', code: 'KeyA', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...over };
}

describe('toCombo', () => {
  it('uppercase key normalizes to lowercase', () => {
    expect(toCombo(makeEvent({ key: 'A' }))).toBe('a');
  });

  // Meta is Ctrl on macOS throughout this codebase (every existing guard reads
  // `ctrlKey || metaKey`), so the normalizer folds it rather than each handler.
  it('Meta is folded into ctrl', () => {
    expect(toCombo(makeEvent({ key: 'v', metaKey: true }))).toBe('ctrl+v');
  });
});

describe('digitSlot', () => {
  // Alt remaps e.key to a symbol on several layouts; e.code stays digit-stable.
  // This is why the accelerator never trusted e.key alone.
  it('prefers e.code when Alt has remapped e.key to a symbol', () => {
    expect(digitSlot(makeEvent({ key: '¡', code: 'Digit1', altKey: true }))).toBe(1);
  });
});
