/**
 * Cap on the unterminated "partial line" a terminal output buffer keeps.
 *
 * Why: full-screen TUIs (Codex/Ratatui) repaint with cursor positioning and
 * never print a newline, so the partial grows for the whole turn. Re-joining
 * and re-splitting it on every chunk is quadratic (a 2.6 MB partial cost
 * ~1.7 ms per chunk, on both the main and renderer threads). Everything that
 * reads a partial — activity previews, `session_read_terminal`, replay on
 * attach — only wants its end, so the head is dropped.
 *
 * Counted in UTF-16 code units, which is what `string.length` measures.
 */
export const PARTIAL_LINE_MAX_CHARS = 64 * 1024;

const ESC = 0x1b;

/**
 * Index just past the escape sequence that starts at `start`, or -1 when it
 * does not end inside `text` (it is still being written, or the text was cut).
 */
function sequenceEnd(text: string, start: number): number {
  const kind = text.charCodeAt(start + 1);
  if (Number.isNaN(kind)) return -1;

  if (kind === 0x5b) { // CSI: parameters 0x30-0x3F, intermediates 0x20-0x2F, final 0x40-0x7E
    for (let i = start + 2; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c >= 0x40 && c <= 0x7e) return i + 1;
      if (c < 0x20 || c > 0x3f) return i; // a control byte aborts it; nothing after it belongs to it
    }
    return -1;
  }

  // OSC ] DCS P SOS X PM ^ APC _: a string, ended by BEL or ST (ESC \).
  if (kind === 0x5d || kind === 0x50 || kind === 0x58 || kind === 0x5e || kind === 0x5f) {
    for (let i = start + 2; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c === 0x07) return i + 1;
      if (c === ESC && text.charCodeAt(i + 1) === 0x5c) return i + 2;
    }
    return -1;
  }

  // Everything else is ESC, optional intermediates (0x20-0x2F), one final byte: ESC ( B, ESC =, ESC \ ...
  let i = start + 1;
  while (i < text.length && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x2f) i++;
  return i < text.length ? i + 1 : -1;
}

/**
 * A partial line held to `max` characters: what is kept, and the head that was dropped.
 *
 * Past the cap it is cut back to half of it, not to the cap exactly: trimming
 * copies the whole string, so cutting to the cap would pay that copy on every
 * chunk of a stream that never prints a newline. Cutting lower pays it once
 * per `max / 2` characters of output.
 *
 * The cut never leaves a stub: if it lands inside an escape sequence (a CSI,
 * or an OSC/DCS string such as a long hyperlink or clipboard payload) the rest
 * of that sequence is dropped with it, so a raw replay does not print
 * "[112;274H" as text. A cut in plain text keeps all of it, escapes nearby or
 * not. It also never opens on the low half of a surrogate pair.
 */
export function splitPartialLine(partial: string, max = PARTIAL_LINE_MAX_CHARS): { kept: string; dropped: string } {
  if (partial.length <= max) return { kept: partial, dropped: '' };
  const cut = partial.length - Math.ceil(max / 2);
  let start = cut;

  // The cut is inside a sequence only if the last escape before it has not ended by the cut.
  const lead = cut > 0 ? partial.lastIndexOf('\x1b', cut - 1) : -1;
  if (lead >= 0) {
    const end = sequenceEnd(partial, lead);
    if (end > cut) start = end;
  }

  const first = partial.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start++;
  return { kept: partial.slice(start), dropped: partial.slice(0, start) };
}

/** The end of a partial line, held to `max` characters. See {@link splitPartialLine}. */
export function capPartialLine(partial: string, max = PARTIAL_LINE_MAX_CHARS): string {
  return splitPartialLine(partial, max).kept;
}
