/**
 * Preview line slicing over a real PtyOutputBuffer: the last N non-blank lines,
 * for whatever N the Session List setting asks for.
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { effectScope, watchEffect, type EffectScope } from 'vue';
import { useSessionPreviews } from '../../renderer/composables/useSessionPreviews';
import { PtyOutputBuffer } from '../../renderer/terminal/pty-output-buffer';
import { setTerminalManager } from '../../renderer/runtime/terminal-provider';

let scope: EffectScope | null = null;

afterEach(() => {
  scope?.stop();
  scope = null;
  setTerminalManager(null);
});

const lines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

describe('useSessionPreviews change detection', () => {
  afterEach(() => vi.useRealTimers());

  it('does not make a row re-read when output leaves its tail unchanged, but does when it changes', async () => {
    vi.useFakeTimers();
    const buffer = new PtyOutputBuffer();
    buffer.append('a', lines(6));
    setTerminalManager({ getOutputBuffer: () => buffer } as never);
    scope = effectScope();
    let reads = 0;
    scope.run(() => {
      const { linesFor } = useSessionPreviews();
      watchEffect(() => { linesFor('a', 3); reads++; });
    });
    expect(reads).toBe(1);

    // Blank rows are skipped by the preview: the tail is the same three lines.
    buffer.append('a', '\n\n   \n');
    await vi.advanceTimersByTimeAsync(300);
    expect(reads).toBe(1);

    buffer.append('a', 'fresh\n');
    await vi.advanceTimersByTimeAsync(300);
    expect(reads).toBe(2);
  });
});

describe('useSessionPreviews after a repaint of a tall window (P-3194)', () => {
  const ROWS = 80;
  // What ConPTY sends when a terminal is resized: every row of the screen, blank or not.
  const repaint = (text: string, row: (n: number) => string) =>
    `\x1b[?25l\x1b[8;${ROWS};120t\x1b[H${text}\x1b[K` + Array.from({ length: ROWS - 1 }, (_, i) => row(i + 2)).join('');

  function preview(data: string): string[] {
    const buffer = new PtyOutputBuffer(50);
    buffer.append('a', data);
    setTerminalManager({ getOutputBuffer: () => buffer } as never);
    scope = effectScope();
    return scope.run(() => useSessionPreviews().linesFor('a', 3))!;
  }

  it.each([
    ['erased rows', () => '\r\n\x1b[K'],
    ['row jumps', (n: number) => `\x1b[${n};1H\x1b[K`],
    ['rows written as spaces', () => '\r\n' + ' '.repeat(120)],
  ])('still shows the last written line: %s', (_name, row) => {
    expect(preview(repaint('hello from the cli', row))).toEqual(['hello from the cli']);
  });

  it('shows a quiet line once after a resize repaint, and a line printed twice twice (P-3285)', () => {
    const resized = (text: string) => repaint(text, () => '\r\n\x1b[K') + '\x1b[2;1H\x1b[?25h';
    expect(preview('hello\r\n' + resized('hello') + resized('hello'))).toEqual(['hello']);
    scope?.stop();
    expect(preview('hello\r\nhello\r\n' + resized('hello\x1b[K\r\nhello'))).toEqual(['hello', 'hello']);
  });

  it('shows nothing for a session that only painted blank rows', () => {
    expect(preview(repaint('', () => '\r\n\x1b[K'))).toEqual([]);
  });
});
