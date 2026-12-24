/**
 * Composable tests — useModalStack, usePanelResize
 *
 * Tests for composables that can be tested without complex DOM/IPC mocking.
 * useGamepad, useKeyboardRelay, and useTerminals wrap external singletons
 * and are covered in integration tests with their parent components.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { SELECTION_KEYS, useModalStack } from '../../renderer/composables/useModalStack.js';

// Hoist the vue mock — onMounted runs immediately, onUnmounted is a no-op.
// This lets us test composables outside a Vue component lifecycle.
vi.mock('vue', async () => {
  const actual = await vi.importActual<typeof import('vue')>('vue');
  return {
    ...actual,
    onMounted: (fn: () => void) => fn(),
    onUnmounted: vi.fn(),
  };
});

// ============================================================================
// useModalStack
// ============================================================================

describe('useModalStack', () => {
  let modalStack: ReturnType<typeof useModalStack>;

  beforeEach(() => {
    modalStack = useModalStack();
    modalStack.clear();
  });

  it('push with duplicate id replaces and moves to top', () => {
    modalStack.push({ id: 'a', handler: () => true, interceptKeys: SELECTION_KEYS });
    modalStack.push({ id: 'b', handler: () => true, interceptKeys: SELECTION_KEYS });
    const newHandler = vi.fn(() => false);
    modalStack.push({ id: 'a', handler: newHandler, interceptKeys: SELECTION_KEYS });

    expect(modalStack.depth.value).toBe(2);
    expect(modalStack.topId.value).toBe('a');

    // New handler should be the one called
    modalStack.handleInput('A');
    expect(newHandler).toHaveBeenCalledWith('A');
  });

  it('handleInput routes to topmost modal', () => {
    const handlerA = vi.fn(() => true);
    const handlerB = vi.fn(() => true);
    modalStack.push({ id: 'a', handler: handlerA, interceptKeys: SELECTION_KEYS });
    modalStack.push({ id: 'b', handler: handlerB, interceptKeys: SELECTION_KEYS });

    const consumed = modalStack.handleInput('DPadUp');
    expect(consumed).toBe(true);
    expect(handlerB).toHaveBeenCalledWith('DPadUp');
    expect(handlerA).not.toHaveBeenCalled();
  });

  it('stack order determines input priority (LIFO)', () => {
    const results: string[] = [];
    modalStack.push({ id: 'bottom', handler: (b) => { results.push(`bottom:${b}`); return true; }, interceptKeys: SELECTION_KEYS });
    modalStack.push({ id: 'middle', handler: (b) => { results.push(`middle:${b}`); return true; }, interceptKeys: SELECTION_KEYS });
    modalStack.push({ id: 'top', handler: (b) => { results.push(`top:${b}`); return true; }, interceptKeys: SELECTION_KEYS });

    modalStack.handleInput('A');
    expect(results).toEqual(['top:A']);

    modalStack.pop(); // remove top
    modalStack.handleInput('B');
    expect(results).toEqual(['top:A', 'middle:B']);
  });
});

// ============================================================================
// usePanelResize (tested with JSDOM)
// ============================================================================

