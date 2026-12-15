import { describe, expect, it } from 'vitest';
import { PARTIAL_LINE_MAX_CHARS, capPartialLine, splitPartialLine } from '../../src/utils/partial-line.js';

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

  describe('a cut through an escape sequence', () => {
    /** `lead` of plain text, then `sequence`, then `after`; cut `into` characters into the sequence. */
    function cutInto(lead: string, sequence: string, after: string, into: number) {
      const text = lead + sequence + after;
      const cut = lead.length + into;
      // keep = ceil(max / 2) chars survive, so this max puts the cut exactly where asked.
      return { text, capped: capPartialLine(text, 2 * (text.length - cut)) };
    }

    it('drops the rest of a long OSC 8 hyperlink up to its string terminator', () => {
      const link = `\x1b]8;;https://example.com/${'path/'.repeat(40)}\x1b\\`;
      const { capped } = cutInto('A'.repeat(1000), link, 'link text\x1b]8;;\x1b\\tail', 120);
      expect(capped).toBe('link text\x1b]8;;\x1b\\tail');
    });

    it('drops the rest of an OSC ended by BEL (window title, OSC 52 clipboard)', () => {
      const clipboard = `\x1b]52;c;${'QUJD'.repeat(100)}\x07`;
      const { capped } = cutInto('A'.repeat(1000), clipboard, 'after', 200);
      expect(capped).toBe('after');
    });

    it('drops the rest of a CSI through its final byte', () => {
      const { capped } = cutInto('A'.repeat(1000), '\x1b[38;5;244;48;2;10;20;30m', 'text', 9);
      expect(capped).toBe('text');
    });

    it('drops a cut ST whose escape was cut away from its backslash', () => {
      const link = `\x1b]8;;https://example.com/x\x1b\\`;
      const { capped } = cutInto('A'.repeat(1000), link, 'link', link.length - 1);
      expect(capped).toBe('link');
    });

    it('drops the stub of a two-byte escape such as a charset designation', () => {
      const { capped } = cutInto('A'.repeat(1000), '\x1b(B', 'after', 1);
      expect(capped).toBe('after');
    });

    it('keeps everything when the cut lands in plain text, even with an escape right after it', () => {
      const lead = 'a'.repeat(1000) + 'BEFORE';
      const { text, capped } = cutInto(lead, '\x1b[31mred\x1b[0m', 'z'.repeat(100), -2);
      expect(capped).toBe(text.slice(text.length - capped.length));
      expect(capped.startsWith('RE\x1b[31mred')).toBe(true);
    });

    it('keeps everything when the cut lands after a complete sequence', () => {
      const { capped } = cutInto('A'.repeat(1000) + '\x1b[0m', '', 'tail text', 0);
      expect(capped).toBe('tail text');
    });

    it('does not treat an escape far behind a finished sequence as the one being cut', () => {
      const lead = '\x1b]8;;http://x\x1b\\' + 'A'.repeat(1000);
      const { capped } = cutInto(lead, '', 'tail text', 0);
      expect(capped).toBe('tail text');
    });

    it('leaves an unterminated sequence as it is rather than dropping what follows', () => {
      const { capped } = cutInto('A'.repeat(1000), '\x1b]8;;https://example.com/' + 'x'.repeat(300), '', 100);
      expect(capped.startsWith('x')).toBe(true);
      expect(capped.length).toBeGreaterThan(100);
    });
  });

  describe('splitPartialLine', () => {
    it('returns the dropped head so a caller can still learn from it', () => {
      const text = 'HEAD' + 'x'.repeat(2000) + 'TAIL';
      const { kept, dropped } = splitPartialLine(text, 2000);
      expect(dropped + kept).toBe(text);
      expect(dropped.startsWith('HEAD')).toBe(true);
      expect(kept.endsWith('TAIL')).toBe(true);
      expect(splitPartialLine('short', 2000)).toEqual({ kept: 'short', dropped: '' });
    });
  });
});
