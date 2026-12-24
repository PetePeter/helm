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

/**
 * What a terminal sends without a key: focus, mouse, and its answers to the CLI's (or ConPTY's) queries. The
 * lookahead leaves out Shift+F3 and its like, which look like a cursor report from the top row.
 */
const REPORT = [
  /\x1b\[[IO]/, /\x1b\[<\d+;\d+;\d+[Mm]/, // focus, mouse
  /\x1b\[[?>=][\d;]*c/, /\x1b\[\??[\d;]+n/, /\x1b\[(?!1;[2-8]R)\??\d+;\d+R/, // device, status, cursor
  /\x1b\[\??\d+;\d+\$y/, /\x1b\[\?\d+u/, /\x1b\[[468];\d+;\d+t/, // mode, keyboard, window size
  /\x1b\]\d+;(?:\d+;)?rgb:[\da-fA-F/]+(?:\x07|\x1b\\)/, /\x1bP[^\x1b]*\x1b\\/, // colour, version and settings
].map(part => part.source).join('|');
const ONLY_REPORTS = new RegExp(`^(?:${REPORT})+$`);

/** Whether the terminal sent all of this by itself. One key among it, or anything unknown, makes it the user's. */
export function isTerminalReport(data: string): boolean {
  return ONLY_REPORTS.test(data);
}

export class UnsentInput {
  private readonly sessions = new Set<string>();

  /** What the user typed or pasted into the terminal. */
  typed(sessionId: string, data: string): void {
    // Its text, like the colour in an answer, is not the user's, and a draft stays a draft.
    if (isTerminalReport(data)) return;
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
