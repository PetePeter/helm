/**
 * Tests for getOrderedSessionIds + buildSessionShortcutMap — pure ordering & slot logic.
 */

import { describe, it, expect } from 'vitest';
import { buildSessionShortcutMap, stepNavIndex } from '../renderer/utils/session-shortcut-map.js';
import type { NavItem } from '../renderer/session-groups.js';

// ============================================================================
// Helpers
// ============================================================================

function makeSessionCard(id: string): NavItem {
  return { type: 'session-card' as const, id, groupIndex: 0 };
}

function makeGroupHeader(id: string): NavItem {
  return { type: 'group-header' as const, id, groupIndex: 0 };
}

// ============================================================================
// getOrderedSessionIds
// ============================================================================

// ============================================================================
// buildSessionShortcutMap (slots 1–9 then 0)
// ============================================================================

describe('buildSessionShortcutMap', () => {

  it('skips snapped-out session IDs — subsequent sessions fill the gaps', () => {
    const navList: NavItem[] = ['a', 'b', 'c', 'd'].map(makeSessionCard);
    const snappedOut = new Set(['c']);
    const map = buildSessionShortcutMap(navList, snappedOut);

    expect(map.get('a')).toBe(1);
    expect(map.get('b')).toBe(2);
    expect(map.has('c')).toBe(false);
    expect(map.get('d')).toBe(3);
    expect(map.size).toBe(3);
  });
});

// ============================================================================
// Consistency: shortcut map key order == getOrderedSessionIds order
// ============================================================================

// ============================================================================
// stepNavIndex — the D-pad / wheel step that skips sessions in a grid
// ============================================================================

describe('stepNavIndex', () => {
  const navList: NavItem[] = [
    makeGroupHeader('/dir/a'),
    makeSessionCard('s1'),
    makeSessionCard('s2'),
    makeGroupHeader('/dir/b'),
    makeSessionCard('s3'),
  ];

  it('steps over a session that is in a grid, in both directions', () => {
    const inGrid = new Set(['s2']);
    expect(stepNavIndex(navList, 1, 1, inGrid)).toBe(3);
    expect(stepNavIndex(navList, 3, -1, inGrid)).toBe(1);
  });
});
