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

/** How far into the kept tail to look for the escape that starts a whole sequence. */
const ESCAPE_REALIGN_WINDOW = 32;

/**
 * A partial line held to `max` characters, keeping its end.
 *
 * Past the cap it is cut back to half of it, not to the cap exactly: trimming
 * copies the whole string, so cutting to the cap would pay that copy on every
 * chunk of a stream that never prints a newline. Cutting lower pays it once
 * per `max / 2` characters of output.
 *
 * The cut is nudged so the kept text does not open on half a character (the
 * low half of a surrogate pair) or on the stub of an escape sequence the cut
 * went through: a raw replay would otherwise print "[112;274H8" as text.
 */
export function capPartialLine(partial: string, max = PARTIAL_LINE_MAX_CHARS): string {
  if (partial.length <= max) return partial;
  let tail = partial.slice(partial.length - Math.ceil(max / 2));

  const first = tail.charCodeAt(0);
  if (first >= 0xdc00 && first <= 0xdfff) tail = tail.slice(1);

  const escape = tail.slice(0, ESCAPE_REALIGN_WINDOW).indexOf('\x1b');
  return escape > 0 ? tail.slice(escape) : tail;
}
