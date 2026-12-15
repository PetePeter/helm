import { PrivateModeTracker } from '../utils/terminal-modes.js';

/**
 * The raw PTY stream of each session, kept so a terminal can be rebuilt in
 * another window (a session moving to or from a grid) with its scrollback.
 *
 * The line-oriented `TerminalOutputBuffer` cannot do this job: it caps at 500
 * lines and collapses carriage returns, which is right for reading text but cuts
 * scrollback on every move. This keeps the bytes as they arrived, replayed
 * through a real xterm parser on the other side.
 *
 * Memory is bounded per session: the cap is in characters (2M by default, the
 * same figure as the renderer's hidden-output queue; roughly 15-25k lines of
 * ordinary output, comfortably more than the 10k-line xterm scrollback it feeds).
 * Past it the oldest chunks go, the head is trimmed to a whole line so a replay
 * does not open mid-sentence, and the private modes the dropped text set (the
 * alternate screen, a hidden cursor, bracketed paste) are carried forward.
 */
export const REPLAY_CAP_CHARS = 2_000_000;

interface Replay {
  chunks: string[];
  size: number;
  /** Modes set by text that has been dropped. Only consulted once something was. */
  modes: PrivateModeTracker;
  trimmed: boolean;
}

export class TerminalReplayBuffer {
  private readonly sessions = new Map<string, Replay>();

  constructor(private readonly capChars = REPLAY_CAP_CHARS) {}

  append(sessionId: string, data: string): void {
    if (!data) return;
    let entry = this.sessions.get(sessionId);
    if (!entry) {
      entry = { chunks: [], size: 0, modes: new PrivateModeTracker(), trimmed: false };
      this.sessions.set(sessionId, entry);
    }
    entry.chunks.push(data);
    entry.size += data.length;
    if (entry.size > this.capChars) this.trim(entry);
  }

  /** The retained stream, prefixed with the modes any dropped head had set. */
  replay(sessionId: string): string {
    const entry = this.sessions.get(sessionId);
    if (!entry) return '';
    const body = entry.chunks.join('');
    return entry.trimmed ? entry.modes.prefix() + body : body;
  }

  size(sessionId: string): number {
    return this.sessions.get(sessionId)?.size ?? 0;
  }

  totalSize(): number {
    let total = 0;
    for (const entry of this.sessions.values()) total += entry.size;
    return total;
  }

  clear(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  clearAll(): void {
    this.sessions.clear();
  }

  private trim(entry: Replay): void {
    entry.trimmed = true;
    // Whole oldest chunks first...
    while (entry.size > this.capChars && entry.chunks.length > 1) {
      const dropped = entry.chunks.shift()!;
      entry.size -= dropped.length;
      entry.modes.observe(dropped);
    }
    // ...then, if one chunk is still over the cap, its head.
    if (entry.size > this.capChars) {
      const only = entry.chunks[0]!;
      const cut = only.length - this.capChars;
      entry.modes.observe(only.slice(0, cut));
      entry.chunks[0] = only.slice(cut);
      entry.size = entry.chunks[0].length;
    }
    // Open on a line boundary: skip the rest of the line the cut landed in.
    const head = entry.chunks[0]!;
    const newline = head.indexOf('\n');
    if (newline >= 0 && newline < head.length - 1) {
      entry.modes.observe(head.slice(0, newline + 1));
      entry.chunks[0] = head.slice(newline + 1);
      entry.size -= newline + 1;
    }
  }
}
