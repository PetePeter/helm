import { describe, expect, it } from 'vitest';
import { TerminalOutputBuffer } from '../src/session/terminal-output-buffer.js';
import { PARTIAL_LINE_MAX_CHARS } from '../src/utils/partial-line.js';
import { stripAnsi } from '../src/utils/strip-ansi.js';

describe('TerminalOutputBuffer', () => {
  it('keeps raw and stripped tails with partial lines', () => {
    const buffer = new TerminalOutputBuffer(10);

    buffer.append('s1', '\x1b[32mhello\x1b[0m\npart', 100);
    buffer.append('s1', 'ial\nlast', 200);

    expect(buffer.tail('s1', 5, 'both')).toEqual({
      raw: ['\x1b[32mhello\x1b[0m', 'partial', 'last'],
      stripped: ['hello', 'partial', 'last'],
      lastOutputAt: 200,
    });
  });

  it('collapses carriage-return redraws to the latest line', () => {
    const buffer = new TerminalOutputBuffer(10);

    buffer.append('s1', 'progress 50%\rprogress 100%\n', 100);

    expect(buffer.tail('s1', 5, 'stripped')).toEqual({
      stripped: ['progress 100%'],
      lastOutputAt: 100,
    });
  });

  it('trims to the configured maximum line count', () => {
    const buffer = new TerminalOutputBuffer(3);

    buffer.append('s1', 'one\ntwo\nthree\nfour\n', 100);

    expect(buffer.tail('s1', 10, 'raw')).toEqual({
      raw: ['two', 'three', 'four'],
      lastOutputAt: 100,
    });
  });

  describe('stripBlankLines', () => {
    it('mode=stripped removes entries where trim() === ""', () => {
      const buffer = new TerminalOutputBuffer(20);

      buffer.append('s1', 'alpha\n\nbeta\n   \ngamma\n', 100);

      const result = buffer.tail('s1', 10, 'stripped', true);
      expect(result.stripped).toEqual(['alpha', 'beta', 'gamma']);
      expect(result.lastOutputAt).toBe(100);
    });

    it('default (no flag) returns same output as before — regression guard', () => {
      const buffer = new TerminalOutputBuffer(20);

      buffer.append('s1', 'alpha\n\nbeta\n', 100);

      const withFalse = buffer.tail('s1', 10, 'stripped', false);
      const withDefault = buffer.tail('s1', 10, 'stripped');
      expect(withFalse).toEqual(withDefault);
      // Blank line is preserved when stripBlankLines is not set.
      expect(withDefault.stripped).toEqual(['alpha', '', 'beta']);
    });

    it('mode=both preserves row correspondence after filtering', () => {
      const buffer = new TerminalOutputBuffer(20);

      // Line 1: ANSI-coloured "hello" → raw has escape codes, stripped has "hello"
      // Line 2: blank → both raw and stripped are blank
      // Line 3: "world"
      buffer.append('s1', '\x1b[32mhello\x1b[0m\n\nworld\n', 100);

      const result = buffer.tail('s1', 10, 'both', true);

      // Blank row (index 1) must be dropped from both arrays.
      expect(result.stripped).toEqual(['hello', 'world']);
      expect(result.raw).toEqual(['\x1b[32mhello\x1b[0m', 'world']);

      // Verify correspondence: raw[i] and stripped[i] describe the same source line.
      result.raw!.forEach((rawLine, i) => {
        // The stripped counterpart must be the ANSI-stripped version of the raw line.
        // We simply check that stripped[i] is non-blank and paired consistently.
        expect(result.stripped![i].trim()).not.toBe('');
      });
    });
  });

  describe('partial line cap (cursor-addressed TUIs never print a newline)', () => {
    /** One Ratatui-style status repaint: cursor positioning, colour, no newline. */
    const repaint = (i: number) => `\x1b[${i % 120};${i % 270}H\x1b[38;5;244mWorking ${i}s\x1b[0m`;

    it('keeps the partial under the cap and keeps its tail, raw and stripped', () => {
      const buffer = new TerminalOutputBuffer(10);
      const chunks = Math.ceil((PARTIAL_LINE_MAX_CHARS * 3) / 'Working 0s'.length);
      for (let i = 0; i < chunks; i++) buffer.append('s1', repaint(i), i);

      const { raw, stripped } = buffer.tail('s1', 5, 'both');
      expect(raw).toHaveLength(1);
      expect(stripped).toHaveLength(1);
      expect(raw![0].length).toBeLessThanOrEqual(PARTIAL_LINE_MAX_CHARS);
      expect(stripped![0].length).toBeLessThanOrEqual(PARTIAL_LINE_MAX_CHARS);
      expect(raw![0].endsWith(repaint(chunks - 1))).toBe(true);
      expect(stripped![0].endsWith(`Working ${chunks - 1}s`)).toBe(true);
    });

    it('never opens the raw tail on the stub of an escape sequence it cut through', () => {
      const buffer = new TerminalOutputBuffer(10);
      // Try many alignments: wherever the cut lands, no CSI stub such as "[112;274H" may survive.
      for (let pad = 0; pad < 40; pad++) {
        buffer.clear('s1');
        buffer.append('s1', 'p'.repeat(pad));
        const chunks = Math.ceil((PARTIAL_LINE_MAX_CHARS * 2) / 'Working 0s'.length);
        for (let i = 0; i < chunks; i++) buffer.append('s1', repaint(i));
        expect(stripAnsi(buffer.tail('s1', 1, 'raw').raw![0])).not.toContain('[');
      }
    });

    it('still sees a state keyword that arrives after a huge newline-free stream', () => {
      const buffer = new TerminalOutputBuffer(10);
      const chunks = Math.ceil((PARTIAL_LINE_MAX_CHARS * 2) / 'Working 0s'.length);
      for (let i = 0; i < chunks; i++) buffer.append('s1', repaint(i));
      buffer.append('s1', '\x1b[2;3HAIAGENT-DONE');

      const stripped = buffer.tail('s1', 1, 'stripped').stripped![0];
      expect(stripped).toContain('AIAGENT-DONE');
      expect(stripped.length).toBeLessThanOrEqual(PARTIAL_LINE_MAX_CHARS);
    });

    it('completes the retained tail as an ordinary line when the newline finally arrives', () => {
      const buffer = new TerminalOutputBuffer(10);
      for (let i = 0; i < 128; i++) buffer.append('s1', 'x'.repeat(1000));
      buffer.append('s1', 'END\nnext');

      const { stripped } = buffer.tail('s1', 5, 'stripped');
      expect(stripped).toHaveLength(2);
      expect(stripped![0].length).toBeLessThanOrEqual(PARTIAL_LINE_MAX_CHARS + 'END'.length);
      expect(stripped![0].endsWith('END')).toBe(true);
      expect(stripped![1]).toBe('next');
    });

    it('collapses carriage returns across newline-free chunks as it did before', () => {
      const buffer = new TerminalOutputBuffer(10);
      buffer.append('s1', 'abc\rdef');
      buffer.append('s1', 'ghi');
      expect(buffer.tail('s1', 1, 'stripped').stripped).toEqual(['defghi']);
      buffer.append('s1', 'jk\rlm');
      expect(buffer.tail('s1', 1, 'stripped').stripped).toEqual(['lm']);
    });
  });

  describe('modes set in the dropped head of a never-newline TUI', () => {
    const redrawPastTheCap = (buffer: TerminalOutputBuffer, rounds = 2) => {
      const chunks = Math.ceil((PARTIAL_LINE_MAX_CHARS * rounds) / 'Working 0s'.length);
      for (let i = 0; i < chunks; i++) buffer.append('s1', `\x1b[${i % 100};${i % 200}HWorking ${i}s`);
    };
    const replay = (buffer: TerminalOutputBuffer) => buffer.tail('s1', 500, 'raw').raw!.join('\r\n');

    it('an attach replay still enters the alternate screen the TUI entered before the cap cut it away', () => {
      const buffer = new TerminalOutputBuffer(500);
      buffer.append('s1', '\x1b[?1049h\x1b[?25l\x1b[?2004h');
      redrawPastTheCap(buffer);

      const raw = replay(buffer);
      expect(raw.startsWith('\x1b[?1049h\x1b[?25l\x1b[?2004h')).toBe(true);
      expect(raw.length).toBeLessThanOrEqual(PARTIAL_LINE_MAX_CHARS);
      // Only the raw replay needs them: the stripped tail is text.
      expect(buffer.tail('s1', 1, 'stripped').stripped![0]).not.toContain('?1049');
    });

    it('sits at the start of the partial, after the lines that came before it', () => {
      const buffer = new TerminalOutputBuffer(500);
      buffer.append('s1', 'shell prompt\n\x1b[?1049h');
      redrawPastTheCap(buffer);

      const lines = buffer.tail('s1', 500, 'raw').raw!;
      expect(lines[0]).toBe('shell prompt');
      expect(lines[1].startsWith('\x1b[?1049h')).toBe(true);
    });

    it('does not re-enter a screen the TUI left, and does not pile up copies across many cuts', () => {
      const left = new TerminalOutputBuffer(500);
      left.append('s1', '\x1b[?1049h');
      redrawPastTheCap(left, 1);
      left.append('s1', '\x1b[?1049l');
      redrawPastTheCap(left, 2);
      expect(replay(left)).not.toContain('\x1b[?1049');

      const inside = new TerminalOutputBuffer(500);
      inside.append('s1', '\x1b[?1049h');
      redrawPastTheCap(inside, 8);
      expect(replay(inside).split('\x1b[?1049h')).toHaveLength(2);
    });

    it('lets the retained text have the last word', () => {
      const buffer = new TerminalOutputBuffer(500);
      buffer.append('s1', '\x1b[?1049h');
      redrawPastTheCap(buffer);
      buffer.append('s1', '\x1b[?1049l');
      // The leave is in the retained tail after the prefix, so a replay ends outside the alt screen.
      const raw = replay(buffer);
      expect(raw.lastIndexOf('\x1b[?1049l')).toBeGreaterThan(raw.lastIndexOf('\x1b[?1049h'));
    });
  });
});
