import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { PtyOutputBuffer } from '../renderer/terminal/pty-output-buffer.js';
import { PARTIAL_LINE_MAX_CHARS } from '../src/utils/partial-line.js';

describe('PtyOutputBuffer', () => {
  let buffer: PtyOutputBuffer;

  beforeEach(() => {
    buffer = new PtyOutputBuffer(10); // max 10 lines
  });

  describe('getLastLines', () => {
    it('returns empty array for unknown session', () => {
      expect(buffer.getLastLines('unknown', 5)).toEqual([]);
    });

    it('stores and retrieves lines from appended data', () => {
      buffer.append('s1', 'hello\nworld\n');
      expect(buffer.getLastLines('s1', 5)).toEqual(['hello', 'world']);
    });

    it('returns only the last N lines when requested', () => {
      buffer.append('s1', 'line1\nline2\nline3\nline4\n');
      expect(buffer.getLastLines('s1', 2)).toEqual(['line3', 'line4']);
    });

    it('handles data arriving in chunks (partial lines)', () => {
      buffer.append('s1', 'hel');
      buffer.append('s1', 'lo\nwor');
      buffer.append('s1', 'ld\n');
      expect(buffer.getLastLines('s1', 5)).toEqual(['hello', 'world']);
    });

    it('includes the current partial line (no trailing newline)', () => {
      buffer.append('s1', 'line1\npartial');
      expect(buffer.getLastLines('s1', 5)).toEqual(['line1', 'partial']);
    });

    it('drops oldest lines when buffer exceeds max', () => {
      // Buffer max is 10 lines
      for (let i = 1; i <= 15; i++) {
        buffer.append('s1', `line${i}\n`);
      }
      const lines = buffer.getLastLines('s1', 20);
      expect(lines.length).toBe(10);
      expect(lines[0]).toBe('line6');
      expect(lines[9]).toBe('line15');
    });

    it('handles multiple sessions independently', () => {
      buffer.append('s1', 'alpha\n');
      buffer.append('s2', 'beta\n');
      buffer.append('s1', 'gamma\n');
      expect(buffer.getLastLines('s1', 5)).toEqual(['alpha', 'gamma']);
      expect(buffer.getLastLines('s2', 5)).toEqual(['beta']);
    });
  });

  describe('ANSI stripping', () => {
    it('strips CSI color sequences', () => {
      buffer.append('s1', '\x1b[32mgreen text\x1b[0m\n');
      expect(buffer.getLastLines('s1', 1)).toEqual(['green text']);
    });

    it('strips bold/underline/italic sequences', () => {
      buffer.append('s1', '\x1b[1mbold\x1b[22m \x1b[4munderline\x1b[24m\n');
      expect(buffer.getLastLines('s1', 1)).toEqual(['bold underline']);
    });

    it('strips a mid-row cursor move', () => {
      buffer.append('s1', '\x1b[2Jhello\x1b[1;9H\n');
      expect(buffer.getLastLines('s1', 1)).toEqual(['hello']);
    });

    it('strips OSC sequences (title changes etc)', () => {
      buffer.append('s1', '\x1b]0;Window Title\x07actual text\n');
      expect(buffer.getLastLines('s1', 1)).toEqual(['actual text']);
    });

    it('strips DEC private mode sequences', () => {
      buffer.append('s1', '\x1b[?1049h\x1b[?25lsome text\x1b[?25h\n');
      expect(buffer.getLastLines('s1', 1)).toEqual(['some text']);
    });
  });

  describe('carriage return handling', () => {
    it('handles \\r\\n as a single newline', () => {
      buffer.append('s1', 'line1\r\nline2\r\n');
      expect(buffer.getLastLines('s1', 5)).toEqual(['line1', 'line2']);
    });

    it('handles \\r mid-line as line overwrite', () => {
      buffer.append('s1', 'loading...\rDone!     \n');
      expect(buffer.getLastLines('s1', 1)).toEqual(['Done!     ']);
    });
  });

  describe('clear', () => {
    it('removes all data for a session', () => {
      buffer.append('s1', 'data\n');
      buffer.clear('s1');
      expect(buffer.getLastLines('s1', 5)).toEqual([]);
    });

    it('does not affect other sessions', () => {
      buffer.append('s1', 'alpha\n');
      buffer.append('s2', 'beta\n');
      buffer.clear('s1');
      expect(buffer.getLastLines('s2', 5)).toEqual(['beta']);
    });
  });

  describe('onUpdate callback', () => {
    it('calls the update callback when data is appended', () => {
      const updates: string[] = [];
      buffer.onUpdate((sessionId) => updates.push(sessionId));
      buffer.append('s1', 'data\n');
      buffer.append('s2', 'data\n');
      expect(updates).toEqual(['s1', 's2']);
    });
  });

  describe('partial line cap (cursor-addressed TUIs never print a newline)', () => {
    const repaint = (i: number) => `\x1b[${i % 120};${(i % 270) + 2}H\x1b[38;5;244mWorking ${i}s\x1b[0m`;

    it('keeps the partial under the cap and keeps its tail', () => {
      const chunks = Math.ceil((PARTIAL_LINE_MAX_CHARS * 3) / 'Working 0s'.length);
      for (let i = 0; i < chunks; i++) buffer.append('s1', repaint(i));

      const lines = buffer.getLastLines('s1', 5);
      expect(lines).toHaveLength(1);
      expect(lines[0].length).toBeLessThanOrEqual(PARTIAL_LINE_MAX_CHARS);
      expect(lines[0].endsWith(`Working ${chunks - 1}s`)).toBe(true);
    });

    it('still previews a keyword that arrives after a huge newline-free stream', () => {
      const chunks = Math.ceil((PARTIAL_LINE_MAX_CHARS * 2) / 'Working 0s'.length);
      for (let i = 0; i < chunks; i++) buffer.append('s1', repaint(i));
      buffer.append('s1', '\x1b[2;3HAIAGENT-DONE');

      const [line] = buffer.getLastLines('s1', 1);
      expect(line).toContain('AIAGENT-DONE');
      expect(line.length).toBeLessThanOrEqual(PARTIAL_LINE_MAX_CHARS);
    });

    it('completes the retained tail as an ordinary line when the newline finally arrives', () => {
      for (let i = 0; i < 128; i++) buffer.append('s1', 'x'.repeat(1000));
      buffer.append('s1', 'END\nnext');

      const lines = buffer.getLastLines('s1', 5);
      expect(lines).toHaveLength(2);
      expect(lines[0].length).toBeLessThanOrEqual(PARTIAL_LINE_MAX_CHARS + 'END'.length);
      expect(lines[0].endsWith('END')).toBe(true);
      expect(lines[1]).toBe('next');
    });
  });
});

describe('PtyOutputBuffer on real ConPTY output (E8: preview lines glued)', () => {
  // Captured from node-pty: cmd.exe started, then `type ansi.txt`. ConPTY moves
  // to row 4 with ESC[4;1H instead of CRLF before the first prompt.
  const sample = readFileSync(join(__dirname, 'fixtures', 'conpty-type-sample.txt'), 'utf8');

  it('breaks lines at ConPTY row jumps instead of gluing them', () => {
    const buffer = new PtyOutputBuffer(200);
    buffer.append('s1', sample);
    const lines = buffer.getLastLines('s1', 200).filter(line => line.trim() !== '');
    expect(lines.slice(0, 3)).toEqual([
      'Microsoft Windows [Version 10.0.26200.9457]',
      '(c) Microsoft Corporation. All rights reserved.',
      'X:\\deleteme\\e2e>type ansi.txt',
    ]);
    expect(lines.at(-1)).toBe('X:\\deleteme\\e2e>');
  });

  it('keeps a mid-row cursor move inside its line', () => {
    const buffer = new PtyOutputBuffer(10);
    buffer.append('s1', 'abc\x1b[3;12Hdef\r\n');
    expect(buffer.getLastLines('s1', 5)).toEqual(['abcdef']);
  });
});
