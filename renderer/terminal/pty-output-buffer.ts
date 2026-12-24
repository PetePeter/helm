/**
 * Ring buffer for PTY output — stores the last N lines per session
 * as ANSI-stripped plain text for preview display. A run of blank lines is
 * stored as one.
 */

import { stripAnsi } from '../../src/utils/strip-ansi.js';
import { capPartialLine } from '../../src/utils/partial-line.js';

export { stripAnsi };

/**
 * A cursor jump to column 1 of a row (CUP `ESC[r;1H` / `ESC[rH` / `ESC[H`, or
 * CNL `ESC[nE`). ConPTY uses these in place of CRLF when it repaints, so
 * stripping them as plain ANSI glued two lines into one ("reserved.X:\>").
 */
// eslint-disable-next-line no-control-regex
const LINE_START_JUMP_RE = /\x1b\[(?:\d*(?:;1?)?H|\d*E)/g;

interface SessionBuffer {
  lines: string[];
  partial: string; // current incomplete line (no newline yet)
}

export class PtyOutputBuffer {
  private buffers = new Map<string, SessionBuffer>();
  private maxLines: number;
  private updateCallbacks: Array<(sessionId: string) => void> = [];

  constructor(maxLines = 50) {
    this.maxLines = maxLines;
  }

  append(sessionId: string, data: string): void {
    let buf = this.buffers.get(sessionId);
    if (!buf) {
      buf = { lines: [], partial: '' };
      this.buffers.set(sessionId, buf);
    }

    // Row jumps become line breaks, then ANSI is stripped and \r\n normalized.
    const clean = stripAnsi(data.replace(LINE_START_JUMP_RE, '\n')).replace(/\r\n/g, '\n');

    // No newline (a cursor-addressed TUI repainting): only the partial moves,
    // so skip re-splitting it. Capped so it cannot grow for a whole turn.
    if (!clean.includes('\n')) {
      buf.partial = capPartialLine(buf.partial + clean);
      this.notify(sessionId);
      return;
    }

    // Combine with any partial line from previous append
    const combined = buf.partial + clean;

    // Split on \n (handles \r\n too since we process \r separately)
    const parts = combined.split('\n');

    // Last element is the new partial (may be empty if data ended with \n)
    buf.partial = capPartialLine(parts.pop() ?? '');

    // Process each completed line
    for (const rawLine of parts) {
      // A CR right before the newline ends the line (CR LF split over two chunks,
      // or CR CR LF); only a CR with text after it overwrites what came before.
      const ended = rawLine.replace(/\r+$/, '');
      const line = ended.substring(ended.lastIndexOf('\r') + 1);
      // One blank row in a run is enough. ConPTY repaints every row of the screen on a
      // resize, and in a tall window the blank ones would push all text out of the buffer.
      const last = buf.lines[buf.lines.length - 1];
      if (line.trim() === '' && last !== undefined && last.trim() === '') continue;
      buf.lines.push(line);
    }

    // Trim to max
    if (buf.lines.length > this.maxLines) {
      buf.lines = buf.lines.slice(-this.maxLines);
    }

    this.notify(sessionId);
  }

  private notify(sessionId: string): void {
    for (const cb of this.updateCallbacks) {
      cb(sessionId);
    }
  }

  getLastLines(sessionId: string, count: number): string[] {
    const buf = this.buffers.get(sessionId);
    if (!buf) return [];

    // Include partial line if non-empty
    const allLines = buf.partial ? [...buf.lines, buf.partial] : [...buf.lines];
    return allLines.slice(-count);
  }

  clear(sessionId: string): void {
    this.buffers.delete(sessionId);
  }

  onUpdate(callback: (sessionId: string) => void): void {
    this.updateCallbacks.push(callback);
  }

  offUpdate(callback: (sessionId: string) => void): void {
    this.updateCallbacks = this.updateCallbacks.filter(cb => cb !== callback);
  }
}
