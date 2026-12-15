import { stripAnsi } from '../utils/strip-ansi.js';
import { splitPartialLine } from '../utils/partial-line.js';
import { PrivateModeTracker } from '../utils/terminal-modes.js';

export type TerminalOutputMode = 'raw' | 'stripped' | 'both';
export type TerminalReadMode = TerminalOutputMode | 'screen';

interface LineBuffer {
  lines: string[];
  partial: string;
  /**
   * Modes set in partial-line text the cap dropped. Raw buffer only: it is
   * replayed to a terminal, while the stripped one is read as text.
   */
  modes?: PrivateModeTracker;
}

interface SessionTerminalBuffer {
  raw: LineBuffer;
  stripped: LineBuffer;
  lastOutputAt?: number;
}

export interface TerminalTail {
  raw?: string[];
  stripped?: string[];
  lastOutputAt?: number;
}

export class TerminalOutputBuffer {
  private buffers = new Map<string, SessionTerminalBuffer>();

  constructor(private readonly maxLines = 500) {}

  append(sessionId: string, data: string, now = Date.now()): void {
    if (!data) return;
    const buffer = this.getOrCreate(sessionId);
    this.appendToLineBuffer(buffer.raw, data);
    this.appendToLineBuffer(buffer.stripped, stripAnsi(data));
    buffer.lastOutputAt = now;
  }

  tail(sessionId: string, lines: number, mode: TerminalOutputMode, stripBlankLines = false): TerminalTail {
    const buffer = this.buffers.get(sessionId);
    if (!buffer) return {};
    const includeRaw = mode === 'raw' || mode === 'both';
    const includeStripped = mode === 'stripped' || mode === 'both';

    let raw = includeRaw ? this.getLines(buffer.raw, lines) : undefined;
    let stripped = includeStripped ? this.getLines(buffer.stripped, lines) : undefined;

    if (stripBlankLines) {
      if (mode === 'both' && raw && stripped) {
        // Drop paired rows where the stripped side is blank to preserve row correspondence.
        const kept = stripped
          .map((s, i) => ({ s, r: raw![i] }))
          .filter(({ s }) => s.trim() !== '');
        raw = kept.map(({ r }) => r);
        stripped = kept.map(({ s }) => s);
      } else {
        if (raw) raw = raw.filter(r => r.trim() !== '');
        if (stripped) stripped = stripped.filter(s => s.trim() !== '');
      }
    }

    return {
      ...(raw !== undefined ? { raw } : {}),
      ...(stripped !== undefined ? { stripped } : {}),
      ...(buffer.lastOutputAt !== undefined ? { lastOutputAt: buffer.lastOutputAt } : {}),
    };
  }

  clear(sessionId: string): void {
    this.buffers.delete(sessionId);
  }

  clearAll(): void {
    this.buffers.clear();
  }

  private getOrCreate(sessionId: string): SessionTerminalBuffer {
    let buffer = this.buffers.get(sessionId);
    if (!buffer) {
      buffer = {
        raw: { lines: [], partial: '', modes: new PrivateModeTracker() },
        stripped: { lines: [], partial: '' },
      };
      this.buffers.set(sessionId, buffer);
    }
    return buffer;
  }

  private appendToLineBuffer(buffer: LineBuffer, data: string): void {
    const normalized = data.replace(/\r\n/g, '\n');

    // No newline: nothing completes, so only the partial moves. This is every
    // chunk of a cursor-addressed TUI, so it must not re-split what it holds.
    // The partial never holds a '\r' (it is collapsed on the way in), so a '\r'
    // in the new data alone decides what survives the collapse.
    if (!normalized.includes('\n')) {
      const carriageReturn = normalized.lastIndexOf('\r');
      buffer.partial = this.capPartial(
        buffer,
        carriageReturn >= 0 ? normalized.slice(carriageReturn + 1) : buffer.partial + normalized,
      );
      return;
    }

    const parts = (buffer.partial + normalized).split('\n');
    buffer.partial = this.capPartial(buffer, this.collapseCarriageReturn(parts.pop() ?? ''));

    for (const part of parts) {
      buffer.lines.push(this.collapseCarriageReturn(part));
    }

    if (buffer.lines.length > this.maxLines) {
      buffer.lines = buffer.lines.slice(-this.maxLines);
    }
  }

  /**
   * Cap the partial, and carry what its dropped head did to the terminal modes
   * in front of what is kept, so a replay of the tail still enters the alternate
   * screen. The prefix is rebuilt from tracked state each time, so it never accumulates.
   */
  private capPartial(buffer: LineBuffer, partial: string): string {
    const { kept, dropped } = splitPartialLine(partial);
    if (!dropped || !buffer.modes) return kept;
    buffer.modes.observe(dropped);
    return buffer.modes.prefix() + kept;
  }

  private getLines(buffer: LineBuffer, count: number): string[] {
    const lines = buffer.partial ? [...buffer.lines, buffer.partial] : [...buffer.lines];
    return lines.slice(-count);
  }

  private collapseCarriageReturn(value: string): string {
    const index = value.lastIndexOf('\r');
    return index >= 0 ? value.slice(index + 1) : value;
  }
}
