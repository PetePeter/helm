/**
 * Sessions with text the user typed and did not send yet. Helm must not press
 * Esc or add a prompt there: it would throw the text away or send it.
 *
 * In memory only, because the input box goes with the CLI. Leans towards "there
 * is text": a user who deleted it again still counts, until the next Enter.
 */
// Cursor keys, and the focus and mouse reports a terminal sends by itself.
const NOT_TEXT = /\x1b(?:\[[<?]?[\d;]*[ -/]*[@-~]|O.|.)?/gs;
const PASTE = /\x1b\[200~([\s\S]*?)\x1b\[201~/g;

export class UnsentInput {
  private readonly sessions = new Set<string>();

  /** What the user typed or pasted into the terminal. */
  typed(sessionId: string, data: string): void {
    // An Enter inside a paste is a line break of the text, not a send.
    const text = data.replace(PASTE, (_all, pasted: string) => pasted.replace(/[\r\n]/g, ' ')).replace(NOT_TEXT, '');
    const afterEnter = text.slice(Math.max(text.lastIndexOf('\r'), text.lastIndexOf('\x03')) + 1);
    if (afterEnter !== text) this.sessions.delete(sessionId);
    if (/[^\x00-\x1f\x7f]/.test(afterEnter)) this.sessions.add(sessionId);
  }

  /** The CLI reported a prompt, or the session is gone. */
  clear(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }
}

export const unsentInput = new UnsentInput();
