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
