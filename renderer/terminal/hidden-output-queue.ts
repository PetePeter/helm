/**
 * Holds PTY output for terminals that aren't on screen.
 *
 * Every session's xterm used to parse every chunk even while hidden, so
 * renderer cost grew with session count. Hidden output is queued here and
 * written in one go when the terminal is shown. The cap bounds memory per
 * session; dropping whole oldest chunks only loses history the 10k-line
 * scrollback would mostly have discarded anyway.
 */
export const HIDDEN_OUTPUT_CAP_CHARS = 2_000_000;

/**
 * Terminal queries (DSR, device attributes, OSC colour queries) expect xterm to
 * reply on the PTY. A CLI that sends one while hidden would block waiting, so
 * such chunks must reach xterm immediately.
 */
const QUERY_PATTERN = /\x1b\[[?>]?[0-9;]*[nc]|\x1b\]\d+;\?/;

export function needsImmediateReply(chunk: string): boolean {
  return QUERY_PATTERN.test(chunk);
}

interface Pending { chunks: string[]; size: number }

export class HiddenOutputQueue {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly capChars = HIDDEN_OUTPUT_CAP_CHARS) {}

  push(sessionId: string, chunk: string): void {
    let entry = this.pending.get(sessionId);
    if (!entry) {
      entry = { chunks: [], size: 0 };
      this.pending.set(sessionId, entry);
    }
    entry.chunks.push(chunk);
    entry.size += chunk.length;
    while (entry.size > this.capChars && entry.chunks.length > 1) {
      entry.size -= entry.chunks.shift()!.length;
    }
  }

  /** Remove and return everything queued for the session. */
  drain(sessionId: string): string {
    const entry = this.pending.get(sessionId);
    if (!entry) return '';
    this.pending.delete(sessionId);
    return entry.chunks.join('');
  }

  delete(sessionId: string): void {
    this.pending.delete(sessionId);
  }

  clear(): void {
    this.pending.clear();
  }
}
