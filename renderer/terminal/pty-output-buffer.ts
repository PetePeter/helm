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

/**
 * Where a repaint can start or end: a jump to the top row, or the cursor shown again.
 * ConPTY's resize repaint is `ESC[H`, every row of the screen, the cursor position, `ESC[?25h`.
 */
// eslint-disable-next-line no-control-regex
const REPAINT_EDGE_RE = /\x1b\[(?:1?(?:;1?)?H|\?25h)/g;
const SHOW_CURSOR = '\x1b[?25h';

/**
 * A program that keeps its cursor hidden gets no `ESC[?25h`: there ConPTY ends the
 * chunk with a move over the last blank row (`ESC[120C`).
 */
// eslint-disable-next-line no-control-regex
const HIDDEN_CURSOR_END_RE = /\x1b\[\d+C$/;

/** The cursor was last put at the start of a row, so what comes next is a new line. */
// eslint-disable-next-line no-control-regex
const ENDS_AT_LINE_START_RE = /\x1b\[\d*(?:;1?)?H$/;

/** An escape sequence cut off by the end of a chunk. */
// eslint-disable-next-line no-control-regex
const CUT_ESCAPE_RE = /\x1b(?:\[[\d;?]*)?$/;

/** The buffer as it was when the cursor jumped to the top row. */
interface Repaint {
  lines: string[];
  partial: string;
  /** Non-blank lines stored since. */
  added: number;
  /** The last thing seen was a jump to the start of a row. Kept here because the end may come in a later chunk. */
  atLineStart: boolean;
}

interface SessionBuffer {
  lines: string[];
  partial: string; // current incomplete line (no newline yet)
  repaint: Repaint | null; // set while a screen repaint may be coming in
}

/** A CR right before the line's end ends it; only a CR with text after it overwrites what came before. */
function overwriteAtCarriageReturn(rawLine: string): string {
  const ended = rawLine.replace(/\r+$/, '');
  return ended.substring(ended.lastIndexOf('\r') + 1);
}

/** The non-blank rows as a screen shows them. ConPTY drops or adds trailing spaces when it repaints. */
function screenRows(lines: readonly string[], partial: string): string[] {
  return [...lines, overwriteAtCarriageReturn(partial)].map(line => line.trimEnd()).filter(line => line !== '');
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
      buf = { lines: [], partial: '', repaint: null };
      this.buffers.set(sessionId, buf);
    }

    let from = 0;
    for (const edge of data.matchAll(REPAINT_EDGE_RE)) {
      const text = data.slice(from, edge.index);
      from = edge.index + edge[0].length;
      this.store(buf, text);
      if (edge[0] === SHOW_CURSOR) this.endRepaint(buf, buf.repaint?.atLineStart ?? false);
      else this.startRepaint(buf);
    }
    const rest = data.slice(from);
    this.store(buf, rest);
    if (buf.repaint) {
      if (HIDDEN_CURSOR_END_RE.test(rest)) this.endRepaint(buf, false);
      // The cut sequence may be the repaint's end. Unseen, later output would count as
      // part of the repaint, so give up on it: a repeated line is better than a lost one.
      else if (CUT_ESCAPE_RE.test(rest)) buf.repaint = null;
    }

    this.notify(sessionId);
  }

  private startRepaint(buf: SessionBuffer): void {
    // Two homes in a row (home, clear, home): nothing was written, the first copy still holds.
    if (buf.repaint && !this.hasNewText(buf, buf.repaint)) return;
    this.endRepaint(buf, false);
    const before: Repaint = { lines: [...buf.lines], partial: buf.partial, added: 0, atLineStart: false };
    this.store(buf, '\n'); // like any jump to the start of a row, it ends the open line
    buf.repaint = before;
  }

  /**
   * This buffer is a log, so a repaint of the same screen would store its rows a second
   * time. When they are exactly the lines the buffer already ended with, put it back as it
   * was. Judged by position and content, never by timing: text a CLI prints twice comes
   * without a jump to the top row. Anything that differs stays stored.
   */
  private endRepaint(buf: SessionBuffer, atLineStart: boolean): void {
    const repaint = buf.repaint;
    buf.repaint = null;
    if (!repaint || !this.hasNewText(buf, repaint)) return;
    const written = buf.lines.filter(line => line.trim() !== '');
    const rows = screenRows(written.slice(written.length - Math.min(repaint.added, written.length)), buf.partial);
    const stored = screenRows(repaint.lines, repaint.partial);
    const offset = stored.length - rows.length;
    if (offset < 0 || !rows.every((row, i) => row === stored[offset + i])) return;
    buf.lines = repaint.lines;
    buf.partial = repaint.partial;
    if (atLineStart && buf.partial.trim() !== '') this.store(buf, '\n');
  }

  private hasNewText(buf: SessionBuffer, repaint: Repaint): boolean {
    return repaint.added > 0 || buf.partial.trim() !== '';
  }

  private store(buf: SessionBuffer, data: string): void {
    if (!data) return;
    if (buf.repaint) buf.repaint.atLineStart = ENDS_AT_LINE_START_RE.test(data);
    // Row jumps become line breaks, then ANSI is stripped and \r\n normalized.
    const clean = stripAnsi(data.replace(LINE_START_JUMP_RE, '\n')).replace(/\r\n/g, '\n');

    // No newline (a cursor-addressed TUI repainting): only the partial moves,
    // so skip re-splitting it. Capped so it cannot grow for a whole turn.
    if (!clean.includes('\n')) {
      buf.partial = capPartialLine(buf.partial + clean);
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
      // The CR may be left over from a CR LF split over two chunks, or from CR CR LF.
      const line = overwriteAtCarriageReturn(rawLine);
      // One blank row in a run is enough. ConPTY repaints every row of the screen on a
      // resize, and in a tall window the blank ones would push all text out of the buffer.
      const last = buf.lines[buf.lines.length - 1];
      if (line.trim() === '' && last !== undefined && last.trim() === '') continue;
      buf.lines.push(line);
      if (buf.repaint && line.trim() !== '') buf.repaint.added++;
    }

    // Trim to max
    if (buf.lines.length > this.maxLines) {
      buf.lines = buf.lines.slice(-this.maxLines);
    }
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
