import { describe, expect, it } from 'vitest';
import { TerminalOutputBuffer } from '../src/session/terminal-output-buffer.js';
import { PARTIAL_LINE_MAX_CHARS } from '../src/utils/partial-line.js';
import { stripAnsi } from '../src/utils/strip-ansi.js';

describe('TerminalOutputBuffer', () => {

  it('collapses carriage-return redraws to the latest line', () => {
    const buffer = new TerminalOutputBuffer(10);

    buffer.append('s1', 'progress 50%\rprogress 100%\n', 100);

    expect(buffer.tail('s1', 5, 'stripped')).toEqual({
      stripped: ['progress 100%'],
      lastOutputAt: 100,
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
  });
});
