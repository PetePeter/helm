/**
 * The few terminal modes a replay cannot do without, learnt from text that is
 * about to be thrown away.
 *
 * Why: a TUI that never prints a newline (Codex/Ratatui) enters the alternate
 * screen once, at the start, and then only repaints. When its partial line is
 * capped, that one `ESC[?1049h` falls in the dropped head, and a raw replay to
 * a freshly attached terminal would draw the TUI into the normal screen. The
 * modes below are the ones whose loss changes what a replay looks like.
 */

/** Modes that switch to the alternate screen. */
const ALT_SCREEN_MODES = new Set([47, 1047, 1049]);
const CURSOR_VISIBLE_MODE = 25;
const BRACKETED_PASTE_MODE = 2004;

const PRIVATE_MODE_SEQUENCE = /\x1b\[\?([0-9;]*)([hl])/g;

export class PrivateModeTracker {
  /** The mode number that entered the alternate screen, while it is on. */
  private altScreen: number | undefined;
  private cursorHidden = false;
  private bracketedPaste = false;

  /** Fold in text that is being dropped; later sequences win. */
  observe(text: string): void {
    if (!text.includes('\x1b[?')) return;
    for (const match of text.matchAll(PRIVATE_MODE_SEQUENCE)) {
      const on = match[2] === 'h';
      for (const param of match[1].split(';')) {
        const mode = Number(param);
        if (ALT_SCREEN_MODES.has(mode)) this.altScreen = on ? mode : undefined;
        else if (mode === CURSOR_VISIBLE_MODE) this.cursorHidden = !on;
        else if (mode === BRACKETED_PASTE_MODE) this.bracketedPaste = on;
      }
    }
  }

  /**
   * Sequences that put a fresh terminal into the state the dropped text left it in.
   * Only modes away from their default are named: setting a default back would
   * have side effects (leaving the alternate screen restores the cursor).
   */
  prefix(): string {
    return (this.altScreen !== undefined ? `\x1b[?${this.altScreen}h` : '')
      + (this.cursorHidden ? `\x1b[?${CURSOR_VISIBLE_MODE}l` : '')
      + (this.bracketedPaste ? `\x1b[?${BRACKETED_PASTE_MODE}h` : '');
  }
}
