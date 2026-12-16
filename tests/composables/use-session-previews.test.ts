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
import { SESSION_PREVIEW_LINE_OPTIONS } from '../../renderer/session-preview-lines';

let scope: EffectScope | null = null;

function previews(buffer: PtyOutputBuffer) {
  setTerminalManager({ getOutputBuffer: () => buffer } as never);
  scope = effectScope();
  return scope.run(() => useSessionPreviews())!;
}

afterEach(() => {
  scope?.stop();
  scope = null;
  setTerminalManager(null);
});

const lines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

describe('useSessionPreviews', () => {
  it.each(SESSION_PREVIEW_LINE_OPTIONS.filter(n => n > 0))('serves the last %i lines', (n) => {
    const buffer = new PtyOutputBuffer();
    buffer.append('a', lines(20));
    const tail = previews(buffer).linesFor('a', n);
    expect(tail).toHaveLength(n);
    expect(tail.at(-1)).toBe('line 20');
    expect(tail[0]).toBe(`line ${20 - n + 1}`);
  });

  it('defaults to 3 lines', () => {
    const buffer = new PtyOutputBuffer();
    buffer.append('a', lines(10));
    expect(previews(buffer).linesFor('a')).toEqual(['line 8', 'line 9', 'line 10']);
  });

  it('skips the blank rows a TUI pads its output with, so the count is of real lines', () => {
    const buffer = new PtyOutputBuffer();
    buffer.append('a', 'one\n\ntwo\n   \n\nthree\n\n\n');
    expect(previews(buffer).linesFor('a', 2)).toEqual(['two', 'three']);
  });

  it('returns what exists when there is less output than asked for', () => {
    const buffer = new PtyOutputBuffer();
    buffer.append('a', 'only\n');
    expect(previews(buffer).linesFor('a', 8)).toEqual(['only']);
    expect(previews(buffer).linesFor('unknown', 8)).toEqual([]);
  });

  it('serves nothing for zero lines rather than the whole buffer', () => {
    const buffer = new PtyOutputBuffer();
    buffer.append('a', lines(5));
    expect(previews(buffer).linesFor('a', 0)).toEqual([]);
  });

  it('serves different counts to different rows from one buffer', () => {
    const buffer = new PtyOutputBuffer();
    buffer.append('a', lines(10));
    const { linesFor } = previews(buffer);
    expect(linesFor('a', 1)).toEqual(['line 10']);
    expect(linesFor('a', 2)).toEqual(['line 9', 'line 10']);
  });
});

describe('useSessionPreviews change detection', () => {
  afterEach(() => vi.useRealTimers());

  it('returns the same array while a session tail is unchanged', () => {
    const buffer = new PtyOutputBuffer();
    buffer.append('a', lines(6));
    const { linesFor } = previews(buffer);
    const first = linesFor('a', 3);
    expect(linesFor('a', 3)).toBe(first);

    buffer.append('a', 'new line\n');
    expect(linesFor('a', 3)).not.toBe(first);
  });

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
