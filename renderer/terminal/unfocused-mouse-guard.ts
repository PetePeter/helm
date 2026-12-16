/**
 * Keeps an unfocused grid tile from sending mouse reports to its CLI.
 *
 * A CLI that asked xterm to track the mouse gets a report for every hover and
 * wheel tick. Keys are already gated (an unfocused tile never takes focus), so
 * the mouse must be too: moving the pointer across the grid, or scrolling over a
 * tile, must not talk to CLIs the user has not selected. Clicks are left alone,
 * since a click is how a tile takes the keyboard.
 *
 * Only while the CLI tracks the mouse: otherwise xterm sends no reports, and
 * wheel scrolling and drag-selection of an unfocused tile keep working.
 */

export interface UnfocusedMouseGuardState {
  /** The tile holds the keyboard. */
  isInteractive(): boolean;
  /** The CLI has switched on a mouse tracking mode. */
  mouseTrackingActive(): boolean;
}

export function installUnfocusedMouseGuard(container: HTMLElement, state: UnfocusedMouseGuardState): () => void {
  // Capture phase on an ancestor of xterm's element, so xterm's own listeners never run.
  const guard = (event: Event): void => {
    if (!state.isInteractive() && state.mouseTrackingActive()) event.stopPropagation();
  };
  container.addEventListener('mousemove', guard, true);
  container.addEventListener('wheel', guard, { capture: true, passive: true });
  return () => {
    container.removeEventListener('mousemove', guard, true);
    container.removeEventListener('wheel', guard, { capture: true } as EventListenerOptions);
  };
}
