/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installUnfocusedMouseGuard } from '../../renderer/terminal/unfocused-mouse-guard';

/** `screen` stands in for xterm's own element: where xterm listens for the mouse. */
function setup(state: { interactive: boolean; tracking: boolean }) {
  const container = document.createElement('div');
  const screen = document.createElement('div');
  container.appendChild(screen);
  document.body.appendChild(container);
  const seen = { move: vi.fn(), wheel: vi.fn(), down: vi.fn(), up: vi.fn() };
  screen.addEventListener('mousemove', seen.move);
  screen.addEventListener('wheel', seen.wheel);
  screen.addEventListener('mousedown', seen.down);
  screen.addEventListener('mouseup', seen.up);
  const dispose = installUnfocusedMouseGuard(container, {
    isInteractive: () => state.interactive,
    mouseTrackingActive: () => state.tracking,
  });
  const fire = (type: string) => screen.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
  return { container, seen, dispose, fire };
}

describe('unfocused tile mouse reports', () => {
  beforeEach(() => { document.body.innerHTML = ''; });
  afterEach(() => { document.body.innerHTML = ''; });

  it('hover and wheel never reach xterm of a tile without the keyboard when the CLI tracks the mouse', () => {
    const t = setup({ interactive: false, tracking: true });
    t.fire('mousemove');
    t.fire('wheel');
    expect(t.seen.move).not.toHaveBeenCalled();
    expect(t.seen.wheel).not.toHaveBeenCalled();
  });

  it('follows focus as it changes, and stops once disposed', () => {
    const state = { interactive: false, tracking: true };
    const t = setup(state);
    t.fire('wheel');
    expect(t.seen.wheel).not.toHaveBeenCalled();

    state.interactive = true;
    t.fire('wheel');
    expect(t.seen.wheel).toHaveBeenCalledTimes(1);

    state.interactive = false;
    t.dispose();
    t.fire('wheel');
    expect(t.seen.wheel).toHaveBeenCalledTimes(2);
  });
});
