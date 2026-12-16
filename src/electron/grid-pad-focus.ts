/**
 * Which grid window has OS focus, for gamepad routing.
 *
 * Chromium's Gamepad API reaches every visible window, so the renderers cannot
 * tell by themselves who the pad is for. Main sees each window's focus and blur
 * and tells all of them, so exactly one acts: the focused grid, or the main
 * window when no grid has focus. See docs/grid-window.md.
 */
export class GridPadFocusTracker {
  private focused: number | null = null;

  get focusedGridId(): number | null {
    return this.focused;
  }

  /** A grid window took OS focus. Returns true when the answer changed. */
  onFocus(gridId: number): boolean {
    if (this.focused === gridId) return false;
    this.focused = gridId;
    return true;
  }

  /**
   * A grid window lost OS focus. A blur from a window that is not the focused
   * one is stale (the next grid's focus already arrived) and changes nothing.
   */
  onBlur(gridId: number): boolean {
    if (this.focused !== gridId) return false;
    this.focused = null;
    return true;
  }

  onClosed(gridId: number): boolean {
    return this.onBlur(gridId);
  }
}
