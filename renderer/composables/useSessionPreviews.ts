import { onScopeDispose, ref, shallowReactive } from 'vue';
import { getTerminalManager, onTerminalManagerChanged } from '../runtime/terminal-provider.js';
import type { PtyOutputBuffer } from '../terminal/pty-output-buffer.js';
import { DEFAULT_SESSION_PREVIEW_LINES } from '../session-preview-lines.js';

/** PTY chunks arrive in bursts; previews refresh at most this often. */
const PREVIEW_THROTTLE_MS = 250;

/**
 * Raw lines read before blank-skipping. TUIs pad their output with empty rows,
 * so the last few raw lines are often all blank.
 */
const PREVIEW_SCAN_LINES = 40;

function sameLines(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((line, i) => line === b[i]);
}

/**
 * Passive PTY tails for Session List rows. Reads the renderer's existing
 * output buffer (already ANSI-stripped). It never copies PTY data into a
 * store, takes focus, or writes a terminal.
 *
 * The line count is asked per read, not fixed at setup: it is a user setting
 * that changes while rows are mounted, and the same buffer serves every count.
 */
export function useSessionPreviews(): { linesFor: (sessionId: string, lineCount?: number) => string[] } {
  /** Bumped when the buffer itself is replaced: every row re-reads. */
  const bufferVersion = ref(0);
  /** Per-session versions, so one busy session re-renders only its own row. */
  const sessionVersions = shallowReactive(new Map<string, number>());
  const dirty = new Set<string>();
  /**
   * The last tail each row read. A burst of output that leaves a session's tail
   * unchanged (blank rows, redraws of lines above the window) would otherwise
   * re-render a row that shows exactly what it showed before.
   */
  const tails = new Map<string, { count: number; lines: string[] }>();
  let outputBuffer: PtyOutputBuffer | null = null;
  let detachBuffer: (() => void) | null = null;
  let throttleTimer: ReturnType<typeof setTimeout> | null = null;

  // Trailing-edge throttle: a burst of pty:data turns into one re-render.
  const invalidate = (sessionId: string): void => {
    dirty.add(sessionId);
    if (throttleTimer !== null) return;
    throttleTimer = setTimeout(() => {
      throttleTimer = null;
      for (const id of dirty) {
        const seen = tails.get(id);
        // Never read = no row to re-render. Same tail = nothing new to show.
        if (!seen || sameLines(readTail(id, seen.count), seen.lines)) continue;
        sessionVersions.set(id, (sessionVersions.get(id) ?? 0) + 1);
      }
      dirty.clear();
    }, PREVIEW_THROTTLE_MS);
  };

  // The manager is built by useAppBootstrap AFTER dock panes mount, so the
  // buffer is resolved reactively. Reading it once at setup would give null.
  const attachBuffer = (buffer: PtyOutputBuffer | null): void => {
    if (buffer === outputBuffer) return;
    detachBuffer?.();
    detachBuffer = null;
    outputBuffer = buffer;
    if (buffer) {
      buffer.onUpdate(invalidate);
      detachBuffer = () => buffer.offUpdate(invalidate);
    }
    bufferVersion.value++;
  };
  attachBuffer(getTerminalManager()?.getOutputBuffer() ?? null);
  const stopManagerWatch = onTerminalManagerChanged(tm => attachBuffer(tm?.getOutputBuffer() ?? null));

  onScopeDispose(() => {
    stopManagerWatch();
    detachBuffer?.();
    if (throttleTimer !== null) clearTimeout(throttleTimer);
    tails.clear();
  });

  function readTail(sessionId: string, lineCount: number): string[] {
    // slice(-0) would return everything, so "no lines" is answered before slicing.
    if (!outputBuffer || lineCount <= 0) return [];
    return outputBuffer.getLastLines(sessionId, PREVIEW_SCAN_LINES)
      .filter(line => line.trim() !== '')
      .slice(-lineCount);
  }

  /** The same array while the tail is unchanged, so a card's props compare equal. */
  function linesFor(sessionId: string, lineCount: number = DEFAULT_SESSION_PREVIEW_LINES): string[] {
    // Reading the versions makes buffer updates a render dependency.
    void bufferVersion.value;
    void sessionVersions.get(sessionId);
    const next = readTail(sessionId, lineCount);
    const seen = tails.get(sessionId);
    if (seen && seen.count === lineCount && sameLines(seen.lines, next)) return seen.lines;
    tails.set(sessionId, { count: lineCount, lines: next });
    return next;
  }

  return { linesFor };
}
