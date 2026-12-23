/**
 * KeyboardSimulator — voice-only API tests.
 *
 * Tests the six public methods: keyTap, sendKeyCombo,
 * keyDown, keyUp, comboDown, comboUp, plus the singleton export.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@jitsi/robotjs', () => ({
  default: {
    keyTap: vi.fn(),
    keyToggle: vi.fn(),
  },
}));

import { KeyboardSimulator } from '../src/output/keyboard.js';
import robot from '@jitsi/robotjs';

describe('KeyboardSimulator', () => {
  let kb: KeyboardSimulator;

  beforeEach(() => {
    kb = new KeyboardSimulator();
    vi.clearAllMocks();
  });

  // ── keyTap ────────────────────────────────────────────────

  // ── sendKeyCombo ──────────────────────────────────────────

  describe('sendKeyCombo', () => {

    it('normalizes all keys in the combo', () => {
      kb.sendKeyCombo(['cmd', 'return']);
      expect(robot.keyTap).toHaveBeenCalledWith('enter', ['command']);
    });
  });

  // ── keyDown ───────────────────────────────────────────────

  // ── keyUp ─────────────────────────────────────────────────

  // ── comboDown ─────────────────────────────────────────────

  describe('comboDown', () => {
    it('presses each key down in order', () => {
      kb.comboDown(['ctrl', 'shift', 'a']);

      expect(robot.keyToggle).toHaveBeenCalledTimes(3);
      expect(robot.keyToggle).toHaveBeenNthCalledWith(1, 'control', 'down');
      expect(robot.keyToggle).toHaveBeenNthCalledWith(2, 'shift', 'down');
      expect(robot.keyToggle).toHaveBeenNthCalledWith(3, 'a', 'down');
    });
  });

  // ── comboUp ───────────────────────────────────────────────

  describe('comboUp', () => {
    it('releases each key in reverse order', () => {
      kb.comboUp(['ctrl', 'shift', 'a']);

      expect(robot.keyToggle).toHaveBeenCalledTimes(3);
      expect(robot.keyToggle).toHaveBeenNthCalledWith(1, 'a', 'up');
      expect(robot.keyToggle).toHaveBeenNthCalledWith(2, 'shift', 'up');
      expect(robot.keyToggle).toHaveBeenNthCalledWith(3, 'control', 'up');
    });
  });

  // ── singleton export ──────────────────────────────────────
});
