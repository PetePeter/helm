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

    it('handles data arriving in chunks (partial lines)', () => {
      buffer.append('s1', 'hel');
      buffer.append('s1', 'lo\nwor');
      buffer.append('s1', 'ld\n');
      expect(buffer.getLastLines('s1', 5)).toEqual(['hello', 'world']);
    });
  });

  describe('ANSI stripping', () => {
    it('strips CSI color sequences', () => {
      buffer.append('s1', '\x1b[32mgreen text\x1b[0m\n');
      expect(buffer.getLastLines('s1', 1)).toEqual(['green text']);
    });

    it('strips OSC sequences (title changes etc)', () => {
      buffer.append('s1', '\x1b]0;Window Title\x07actual text\n');
      expect(buffer.getLastLines('s1', 1)).toEqual(['actual text']);
    });
  });

  describe('carriage return handling', () => {

    it('handles \\r mid-line as line overwrite', () => {
      buffer.append('s1', 'loading...\rDone!     \n');
      expect(buffer.getLastLines('s1', 1)).toEqual(['Done!     ']);
    });
  });

  describe('line ends and blank rows', () => {
    it('keeps the text when CR LF is split over two chunks, or the CR is doubled', () => {
      buffer.append('s1', 'split\r');
      buffer.append('s1', '\ndoubled\r\r\n');
      expect(buffer.getLastLines('s1', 5)).toEqual(['split', 'doubled']);
    });

    it('stores a run of blank rows as one, also across chunks', () => {
      buffer.append('s1', 'one\r\n\r\n');
      for (let i = 0; i < 30; i++) buffer.append('s1', i % 2 ? '\x1b[K\r\n' : ' '.repeat(120) + '\r\n');
      buffer.append('s1', 'two\r\n');
      expect(buffer.getLastLines('s1', 10)).toEqual(['one', '', 'two']);
    });
  });

  describe('partial line cap (cursor-addressed TUIs never print a newline)', () => {
    const repaint = (i: number) => `\x1b[${i % 120};${(i % 270) + 2}H\x1b[38;5;244mWorking ${i}s\x1b[0m`;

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
});
