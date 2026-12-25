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

describe('PtyOutputBuffer on a ConPTY resize repaint (P-3285: last line shown twice)', () => {
  // The shapes below are what node-pty delivered for small programs resized to 120x40.
  const HIDE = '\x1b[?25l';
  const SHOW = '\x1b[?25h';
  const rows = (texts: string[], height = 40) =>
    Array.from({ length: height }, (_, i) => `${texts[i] ?? ''}\x1b[K`).join('\r\n');
  const repaint = (texts: string[], cursor: string, height = 40) =>
    `${HIDE}\x1b[8;${height};120t\x1b[H${rows(texts, height)}\x1b[${cursor}H${SHOW}`;

  let buffer: PtyOutputBuffer;
  beforeEach(() => { buffer = new PtyOutputBuffer(50); });
  const shown = () => buffer.getLastLines('s1', 50).filter(line => line.trim() !== '');

  it('stores a quiet line once, however often the terminal is resized', () => {
    buffer.append('s1', `${HIDE}\x1b[2J\x1b[m\x1b[Hhello\r\n\x1b]0;node.exe\x07${SHOW}`);
    for (let i = 0; i < 3; i++) buffer.append('s1', repaint(['hello'], '2;1'));
    expect(shown()).toEqual(['hello']);
  });

  it('keeps an open prompt open, so typed text still joins it', () => {
    buffer.append('s1', 'hello\r\n> ');
    buffer.append('s1', repaint(['hello', '>'], '2;3'));
    buffer.append('s1', 'dir');
    expect(shown()).toEqual(['hello', '> dir']);
  });

  it('starts a new line after the repaint when the cursor went to the start of a row', () => {
    buffer.append('s1', 'one\r\ntwo');
    buffer.append('s1', repaint(['one', 'two'], '3;1'));
    buffer.append('s1', 'three');
    expect(shown()).toEqual(['one', 'two', 'three']);
  });

  it('remembers that row start when the show-cursor comes in the next chunk', () => {
    buffer.append('s1', 'one\r\ntwo');
    buffer.append('s1', repaint(['one', 'two'], '3;1').slice(0, -SHOW.length));
    buffer.append('s1', `${SHOW}three`);
    expect(shown()).toEqual(['one', 'two', 'three']);
  });

  it('compares a progress line by what its last carriage return left', () => {
    buffer.append('s1', '10%\r20%');
    buffer.append('s1', repaint(['20%'], '1;4'));
    expect(shown()).toHaveLength(1);
  });

  it('keeps a line the CLI prints twice, before or after a repaint', () => {
    buffer.append('s1', 'same\r\nsame\r\n');
    buffer.append('s1', repaint(['same', 'same'], '3;1'));
    expect(shown()).toEqual(['same', 'same']);
    buffer.append('s1', 'same\r\n');
    expect(shown()).toEqual(['same', 'same', 'same']);
  });

  it('handles text before, between and after two repaints in one chunk', () => {
    buffer.append('s1',
      `a\r\n${repaint(['a'], '2;1')}b\r\n${repaint(['a', 'b'], '3;1')}c\r\n`);
    expect(shown()).toEqual(['a', 'b', 'c']);
  });

  it('recognises a repaint cut at any point, and never loses text to the cut', () => {
    const frame = repaint(['one', 'two'], '3;1', 5);
    for (let cut = 1; cut < frame.length; cut++) {
      buffer.clear('s1');
      buffer.append('s1', 'one\r\ntwo\r\n');
      buffer.append('s1', frame.slice(0, cut));
      buffer.append('s1', frame.slice(cut));
      buffer.append('s1', 'three\r\n');
      const text = shown().join('\n');
      expect(text.startsWith('one\ntwo'), `cut ${cut}`).toBe(true);
      expect(text.endsWith('three'), `cut ${cut}`).toBe(true);
      // A cut between rows, outside any escape sequence, is still one repaint.
      if (frame.slice(0, cut).endsWith('\r\n')) expect(shown(), `cut ${cut}`).toEqual(['one', 'two', 'three']);
    }
  });

  it('does not swallow a repeated line that follows a cut show-cursor', () => {
    buffer.append('s1', 'x\r\nx\r\nx\r\n');
    const frame = repaint(['x', 'x'], '3;1', 3);
    buffer.append('s1', frame.slice(0, -3));
    buffer.append('s1', frame.slice(-3) + '\r\nx\r\n');
    buffer.append('s1', SHOW);
    expect(shown().length).toBeGreaterThanOrEqual(4);
  });

  it('recognises the repaint of a program that hides its cursor: no show-cursor, only a full-width move', () => {
    buffer.append('s1', `${HIDE}\x1b[Hx\r\nx\r\nx`);
    buffer.append('s1', `\x1b[8;40;120t\x1b[H${rows(['x', 'x', 'x'])}\x1b[120C`);
    expect(shown()).toEqual(['x', 'x', 'x']);
    buffer.append('s1', '\x1b[4;1Hx');
    expect(shown()).toEqual(['x', 'x', 'x', 'x']);
  });

  it('keeps everything when a second cursor home comes before the first repaint ended', () => {
    buffer.append('s1', 'one\r\ntwo\r\n');
    buffer.append('s1', `${HIDE}\x1b[Hnew text\r\n${repaint(['one', 'two'], '3;1')}`);
    expect(shown()).toEqual(['one', 'two', 'new text', 'one', 'two']);
  });

  it('drops both repaints when the first ran into a second one', () => {
    buffer.append('s1', 'one\r\ntwo\r\n');
    buffer.append('s1', `${HIDE}\x1b[H${rows(['one', 'two'])}${repaint(['one', 'two'], '3;1')}`);
    expect(shown()).toEqual(['one', 'two']);
  });

  it('keeps a repaint whose text differs from what was stored', () => {
    buffer.append('s1', 'one\r\ntwo\r\n');
    buffer.append('s1', repaint(['one', 'two', 'three'], '4;1'));
    expect(shown()).toEqual(['one', 'two', 'one', 'two', 'three']);
  });

  it('leaves a jump to another row alone', () => {
    buffer.append('s1', 'one\r\n');
    buffer.append('s1', `${HIDE}\x1b[5;1Hone\x1b[K${SHOW}`);
    expect(shown()).toEqual(['one', 'one']);
  });

  it('restores the older lines when the repaint is taller than the buffer', () => {
    const all = Array.from({ length: 48 }, (_, i) => `line ${i}`);
    buffer.append('s1', all.join('\r\n') + '\r\n');
    const frame = repaint(all.slice(20), '29;1', 80);
    buffer.append('s1', frame.slice(0, 200));
    buffer.append('s1', frame.slice(200));
    expect(shown()).toEqual(all);

    const tall = Array.from({ length: 70 }, (_, i) => `row ${i}`);
    buffer.append('s1', tall.join('\r\n') + '\r\n');
    buffer.append('s1', repaint(tall, '71;1', 80));
    expect(new Set(shown()).size).toBe(shown().length);
    expect(shown().at(-1)).toBe('row 69');
  });

  it('forgets an open repaint on clear', () => {
    buffer.append('s1', 'old\r\n');
    buffer.append('s1', `${HIDE}\x1b[H`);
    buffer.clear('s1');
    buffer.append('s1', `old\r\n${SHOW}`);
    buffer.append('s1', 'new\r\n');
    expect(shown()).toEqual(['old', 'new']);
  });

  it('shows output at once while a repaint never ends', () => {
    buffer.append('s1', `old\r\n${HIDE}\x1b[Hfresh`);
    expect(shown()).toEqual(['old', 'fresh']);
  });
});
