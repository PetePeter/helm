// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { beginDragGesture } from '../renderer/drag-gesture.js';

function press(target: Element, button = 0): MouseEvent {
  const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button });
  Object.defineProperty(event, 'target', { value: target });
  return event;
}

const fire = (type: string, x = 0) =>
  window.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x }));

describe('beginDragGesture', () => {
  afterEach(() => { document.body.innerHTML = ''; fire('mouseup'); });

  it('still sees the release when an element stops propagation', () => {
    const stopper = document.createElement('button');
    stopper.addEventListener('mouseup', (e) => e.stopPropagation());
    document.body.appendChild(stopper);
    const onEnd = vi.fn();
    beginDragGesture(press(document.body), { onEnd });
    stopper.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    expect(onEnd).toHaveBeenCalledOnce();
  });
});
