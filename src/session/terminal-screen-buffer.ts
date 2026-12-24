// @xterm/headless is CommonJS and main is an unbundled ESM import of it, so a
// named import fails at load time under Node — only the default export works.
import xtermHeadless from '@xterm/headless';
import type { Terminal as HeadlessTerminal } from '@xterm/headless';
import { logger } from '../utils/logger.js';

const { Terminal } = xtermHeadless;
type Terminal = HeadlessTerminal;

interface TerminalSize {
  cols: number;
  rows: number;
}

export interface TerminalScreenTail {
  screen: string[];
  /** The cursor's index in [screen]; absent when it is hidden or above the rows that were asked for. */
  cursorRow?: number;
}

/** Maintains xterm's rendered screen for snapshot clients while output tails stay chronological. */
export class TerminalScreenBuffer {
  private readonly terminals = new Map<string, Terminal>();
  private readonly hiddenCursors = new Set<string>();
  private readonly pendingWrites = new Map<string, Promise<void>>();
  private readonly pendingFlushes = new Map<string, () => void>();

  attach(sessionId: string, size: TerminalSize): void {
    this.clear(sessionId);
    const terminal = new Terminal({
      // Reading terminal.buffer is an xterm proposed API; screen snapshots need it.
      allowProposedApi: true,
      cols: Math.max(1, size.cols),
      rows: Math.max(1, size.rows),
      scrollback: MAX_SCROLLBACK,
    });
    this.trackCursorVisibility(sessionId, terminal);
    this.terminals.set(sessionId, terminal);
  }

  append(sessionId: string, data: string): void {
    const terminal = this.terminals.get(sessionId);
    if (!terminal || !data) return;

    let complete!: () => void;
    const pending = new Promise<void>((resolve) => { complete = resolve; });
    this.pendingWrites.set(sessionId, pending);
    this.pendingFlushes.set(sessionId, complete);
    try {
      terminal.write(data, () => {
        complete();
        if (this.pendingWrites.get(sessionId) === pending) this.pendingWrites.delete(sessionId);
        if (this.pendingFlushes.get(sessionId) === complete) this.pendingFlushes.delete(sessionId);
      });
    } catch (error) {
      this.clear(sessionId);
      logger.error(`[PTY] xterm screen update failed for ${sessionId}: ${error}`);
    }
  }

  resize(sessionId: string, size: TerminalSize): void {
    this.terminals.get(sessionId)?.resize(
      Math.max(1, size.cols),
      Math.max(1, size.rows),
    );
  }

  async tail(sessionId: string, requestedLines: number): Promise<TerminalScreenTail> {
    const terminal = this.terminals.get(sessionId);
    if (!terminal) return { screen: [] };
    await this.pendingWrites.get(sessionId);
    if (this.terminals.get(sessionId) !== terminal) return { screen: [] };

    const buffer = terminal.buffer.active;
    const end = buffer.length;
    const start = Math.max(0, end - Math.min(MAX_SCROLLBACK, Math.max(1, requestedLines)));
    const screen = Array.from({ length: end - start }, (_, index) =>
      buffer.getLine(start + index)?.translateToString(true) ?? '',
    );
    const cursorRow = buffer.baseY + buffer.cursorY - start;
    return { screen, ...(cursorRow >= 0 && !this.hiddenCursors.has(sessionId) ? { cursorRow } : {}) };
  }

  /**
   * Claude hides the cursor and leaves it below its text, so a hidden cursor marks no row worth showing.
   * xterm has no public read of this, only the sequences; returning false lets it handle them too.
   */
  private trackCursorVisibility(sessionId: string, terminal: Terminal): void {
    const shown = (): boolean => { this.hiddenCursors.delete(sessionId); return false; };
    terminal.parser.registerCsiHandler({ prefix: '?', final: 'l' }, params => {
      if (params.includes(CURSOR_VISIBLE_MODE)) this.hiddenCursors.add(sessionId);
      return false;
    });
    terminal.parser.registerCsiHandler({ prefix: '?', final: 'h' }, params => params.includes(CURSOR_VISIBLE_MODE) && shown());
    terminal.parser.registerCsiHandler({ intermediates: '!', final: 'p' }, shown);
    terminal.parser.registerEscHandler({ final: 'c' }, shown);
  }

  /** The rows on screen now (no scrollback), once every write so far has been applied. */
  async viewport(sessionId: string): Promise<string[]> {
    const terminal = this.terminals.get(sessionId);
    if (!terminal) return [];
    await this.pendingWrites.get(sessionId);
    if (this.terminals.get(sessionId) !== terminal) return [];

    const buffer = terminal.buffer.active;
    return Array.from({ length: terminal.rows }, (_, index) =>
      buffer.getLine(buffer.baseY + index)?.translateToString(true) ?? '',
    );
  }

  clear(sessionId: string): void {
    this.pendingFlushes.get(sessionId)?.();
    this.pendingFlushes.delete(sessionId);
    this.pendingWrites.delete(sessionId);
    this.terminals.get(sessionId)?.dispose();
    this.terminals.delete(sessionId);
    this.hiddenCursors.delete(sessionId);
  }

  clearAll(): void {
    for (const flush of this.pendingFlushes.values()) flush();
    for (const terminal of this.terminals.values()) terminal.dispose();
    this.terminals.clear();
    this.hiddenCursors.clear();
    this.pendingWrites.clear();
    this.pendingFlushes.clear();
  }
}

const MAX_SCROLLBACK = 500;
/** DECTCEM: the private mode that shows the cursor. */
const CURSOR_VISIBLE_MODE = 25;
