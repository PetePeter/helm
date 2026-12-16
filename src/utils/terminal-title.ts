/**
 * The terminal title a PTY chunk sets (OSC 0 or OSC 2), if any.
 *
 * Main tracks it on SessionInfo because a title is announced once, when the CLI
 * starts: an xterm created later (a session moved to a grid window and back)
 * never sees it again, so the title must live with the session, not the view.
 */
// eslint-disable-next-line no-control-regex
const OSC_TITLE_RE = /\x1b\][02];([^\x07\x1b]*)(?:\x07|\x1b\\)/g;

/** The last title set in `data`, or undefined when the chunk sets none. */
export function lastTerminalTitle(data: string): string | undefined {
  let title: string | undefined;
  for (const match of data.matchAll(OSC_TITLE_RE)) title = match[1];
  return title;
}
