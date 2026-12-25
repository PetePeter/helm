/**
 * Codex's own sign that it can take a prompt: `ESC ] 7501 ; state=idle:app=codex`, sent just after its
 * conversation exists (recorded with 0.178.0). Its input box is drawn earlier and keeps what is typed, but
 * a prompt submitted before the conversation exists is lost (P-3141: 44 of 44 live starts, none after it).
 */
const IDLE_SIGN = /\x1b\]7501;[^\x07\x1b]*\bstate=idle(?=[:;\x07\x1b])/;
/** Kept from the chunk before, as the PTY may split the sign anywhere. */
const CARRY_LENGTH = 128;

/** Watches one start of a CLI; once seen, the sign stays seen, whatever state comes later. */
export class CodexIdleSign {
  private carry = '';
  private found = false;

  get seen(): boolean {
    return this.found;
  }

  observe(chunk: string): void {
    if (this.found) return;
    const text = this.carry + chunk;
    this.found = IDLE_SIGN.test(text);
    this.carry = this.found ? '' : text.slice(-CARRY_LENGTH);
  }
}
