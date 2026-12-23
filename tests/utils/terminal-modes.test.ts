import { describe, expect, it } from 'vitest';
import { PrivateModeTracker } from '../../src/utils/terminal-modes.js';

function prefixAfter(...chunks: string[]): string {
  const tracker = new PrivateModeTracker();
  for (const chunk of chunks) tracker.observe(chunk);
  return tracker.prefix();
}

describe('PrivateModeTracker', () => {

  it('restores the alternate screen however it was entered', () => {
    expect(prefixAfter('x\x1b[?1049hy')).toBe('\x1b[?1049h');
    expect(prefixAfter('\x1b[?1047h')).toBe('\x1b[?1047h');
    expect(prefixAfter('\x1b[?47h')).toBe('\x1b[?47h');
  });

  it('lets the last word win, and says nothing once a mode is back at its default', () => {
    expect(prefixAfter('\x1b[?1049h', '\x1b[?1049l')).toBe('');
    expect(prefixAfter('\x1b[?25l', '\x1b[?25h')).toBe('');
    expect(prefixAfter('\x1b[?1049l', '\x1b[?1049h')).toBe('\x1b[?1049h');
  });

  it('is stable when its own prefix is observed again', () => {
    const tracker = new PrivateModeTracker();
    tracker.observe('\x1b[?1049h\x1b[?25l');
    const first = tracker.prefix();
    tracker.observe(first + 'redraw');
    expect(tracker.prefix()).toBe(first);
  });
});
