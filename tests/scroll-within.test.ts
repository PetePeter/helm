/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
import { scrollWithin } from '../renderer/scroll-within.js';

/** jsdom has no layout: stub the two rects the helper reads. */
function setup(scrollTop: number, row: { top: number; bottom: number }) {
  const container = document.createElement('div');
  const el = document.createElement('div');
  container.appendChild(el);
  container.scrollTop = scrollTop;
  container.getBoundingClientRect = () => ({ top: 100, bottom: 300 } as DOMRect);
  el.getBoundingClientRect = () => ({ top: row.top, bottom: row.bottom } as DOMRect);
  return { container, el };
}

describe('scrollWithin', () => {

  it('never scrolls an ancestor of the container', () => {
    const outer = document.createElement('div');
    const { container, el } = setup(500, { top: 0, bottom: 40 });
    outer.appendChild(container);
    outer.scrollTop = 30;
    scrollWithin(container, el);
    expect(outer.scrollTop).toBe(30);
  });
});
