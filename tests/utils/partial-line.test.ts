import { describe, expect, it } from 'vitest';
import { capPartialLine } from '../../src/utils/partial-line.js';

describe('capPartialLine', () => {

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

    it('drops a cut ST whose escape was cut away from its backslash', () => {
      const link = `\x1b]8;;https://example.com/x\x1b\\`;
      const { capped } = cutInto('A'.repeat(1000), link, 'link', link.length - 1);
      expect(capped).toBe('link');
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
});
