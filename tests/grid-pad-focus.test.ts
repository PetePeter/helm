import { describe, expect, it } from 'vitest';
import { GridPadFocusTracker } from '../src/electron/grid-pad-focus';

describe('GridPadFocusTracker', () => {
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
