import { describe, expect, it } from 'vitest';
import { PARTIAL_LINE_MAX_CHARS, capPartialLine } from '../../src/utils/partial-line.js';

describe('capPartialLine', () => {
  it('leaves a partial at or under the cap untouched', () => {
    const exact = 'x'.repeat(PARTIAL_LINE_MAX_CHARS);
    expect(capPartialLine('short')).toBe('short');
    expect(capPartialLine(exact)).toBe(exact);
  });

  it('keeps the tail, never the head', () => {
    const capped = capPartialLine('HEAD' + 'x'.repeat(PARTIAL_LINE_MAX_CHARS) + 'TAIL');
    expect(capped.length).toBeLessThanOrEqual(PARTIAL_LINE_MAX_CHARS);
    expect(capped.endsWith('TAIL')).toBe(true);
    expect(capped).not.toContain('HEAD');
  });

  it('cuts back to half the cap so the copy is not paid on every chunk', () => {
    const capped = capPartialLine('x'.repeat(2001), 2000);
    expect(capped).toHaveLength(1000);
  });

  it('opens a raw tail on a whole escape sequence instead of the end of one it cut through', () => {
    const repaint = '\x1b[112;274H8';
    const stream = repaint.repeat(Math.ceil(PARTIAL_LINE_MAX_CHARS / repaint.length) + 50);
    const capped = capPartialLine(stream, 1000);
    expect(capped.length).toBeLessThanOrEqual(1000);
    expect(capped.startsWith('\x1b[112;274H8')).toBe(true);
  });

  it('does not open on the second half of a surrogate pair', () => {
    const emoji = '\u{1F600}';
    // 20 code units, cap 7: the cut lands at 4 units, on a pair boundary or inside one.
    const capped = capPartialLine(emoji.repeat(10), 7);
    expect(capped.charCodeAt(0)).toBeLessThan(0xdc00);
    expect(capped).toBe(emoji.repeat(2));
    const odd = capPartialLine(emoji.repeat(10), 9);
    expect(odd.charCodeAt(0)).toBeLessThan(0xdc00);
    expect(odd).toBe(emoji.repeat(2));
  });
});
