import { describe, expect, it } from 'vitest';
import { GridPadFocusTracker } from '../src/electron/grid-pad-focus';

describe('GridPadFocusTracker', () => {
  it('starts with no grid focused, and reports a change only when the answer changes', () => {
    const tracker = new GridPadFocusTracker();
    expect(tracker.focusedGridId).toBeNull();
    expect(tracker.onFocus(1)).toBe(true);
    expect(tracker.focusedGridId).toBe(1);
    expect(tracker.onFocus(1)).toBe(false);
  });

  it('a blur clears the focus, and a blur from a window that is not the focused one is ignored', () => {
    const tracker = new GridPadFocusTracker();
    tracker.onFocus(1);
    expect(tracker.onBlur(2)).toBe(false);
    expect(tracker.focusedGridId).toBe(1);
    expect(tracker.onBlur(1)).toBe(true);
    expect(tracker.focusedGridId).toBeNull();
  });

  it('moving focus between two grids never lets the late blur of the first wipe the second', () => {
    const tracker = new GridPadFocusTracker();
    tracker.onFocus(1);
    // The OS can deliver the new window's focus before the old window's blur.
    tracker.onFocus(2);
    tracker.onBlur(1);
    expect(tracker.focusedGridId).toBe(2);
  });

  it('closing the focused grid hands the pad back to main', () => {
    const tracker = new GridPadFocusTracker();
    tracker.onFocus(3);
    expect(tracker.onClosed(3)).toBe(true);
    expect(tracker.focusedGridId).toBeNull();
    expect(tracker.onClosed(3)).toBe(false);
  });
});
