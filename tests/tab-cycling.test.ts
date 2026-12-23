// @vitest-environment jsdom

import { describe, it, expect } from 'vitest';
import { resolveNextTerminalId } from '../renderer/tab-cycling.js';

describe('Tab cycling (Ctrl+Tab order)', () => {
  // Sessions sorted by display order: A, B, C
  // Terminals created in different order: C, A, B
  const sortedIds = ['A', 'B', 'C'];
  const terminalIds = ['C', 'A', 'B']; // insertion order

  describe('forward (Ctrl+Tab)', () => {

    it('wraps C → A at the end', () => {
      expect(resolveNextTerminalId(sortedIds, terminalIds, 'C', 1)).toBe('A');
    });
  });

  describe('edge cases', () => {

    it('skips sessions without terminals', () => {
      // Display order: A, B, C, D — but only A and D have terminals
      const sorted = ['A', 'B', 'C', 'D'];
      const terminals = ['D', 'A']; // only these have PTYs
      expect(resolveNextTerminalId(sorted, terminals, 'A', 1)).toBe('D');
      expect(resolveNextTerminalId(sorted, terminals, 'D', 1)).toBe('A');
    });
  });

  describe('navList-based ordering (group-aware)', () => {

    it('reaches collapsed-group sessions appended after visible ones', () => {
      // Visible: A, B | Collapsed group has: C
      // Tab cycle order: A, B, C
      const tabCycleOrder = ['A', 'B', 'C'];
      const terminals = ['C', 'A', 'B'];
      expect(resolveNextTerminalId(tabCycleOrder, terminals, 'B', 1)).toBe('C');
      expect(resolveNextTerminalId(tabCycleOrder, terminals, 'C', 1)).toBe('A');
    });
  });
});
