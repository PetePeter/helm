/**
 * The keep-warm ping's text. Pure, so the renderer can show the default too.
 * A CLI type configures only the words; the wrapper is added at send time.
 */

/** A ping is wrapped in these so quick compact can drop the whole thing: bracket
 *  delimiters, no braces, so sequence escaping ships them byte for byte. */
export const HEARTBEAT_OPEN = '[HEARTBEAT_START]';
export const HEARTBEAT_CLOSE = '[HEARTBEAT_END]';

/** Default ping text: short housekeeping guidance. Per CLI: keepWarmPrompt. */
export const KEEP_WARM_DEFAULT_TEXT =
  'heartbeat. Check your context level with session_get using your own HELM_SESSION_ID instead of estimating. If it is amber or red and you have not already reminded the user since compacting, briefly suggest Helm Quick Compact; do not run it automatically. ' +
  'If you have a manifesto artifact, re-read it and bring it up to date; if the work spans turns and you have none, create one. ' +
  'If any worker sessions you spawned are still in flight and you have not checked recently, consider checking their progress or whether they are stuck.';

/** Added for a factory or sequence manager, whatever the CLI's text: a manager's idle time is its team's stall. */
export const KEEP_WARM_MANAGER_TEXT =
  'You manage a team: check your subordinates\' status with factory_status (not by reading terminals) and act on it now. Land finished work, start the next startable plan, and unblock any member that is stuck or waiting on you.';

const MARKERS = /\[HEARTBEAT_(?:START|END)\]/gi;

/**
 * What a keep-warm ping types (sequence syntax): the configured text, or the
 * default when blank, inside the fixed marker pair. Markers and a leading
 * `{Esc}` already in the text are dropped (older configs stored the whole
 * ping), and it is kept to one line so the pair always bounds a single prompt.
 */
export function buildKeepWarmPrompt(text?: string, options: { manager?: boolean } = {}): string {
  const body = (text ?? '')
    .replace(MARKERS, '')
    .replace(/\s*\r?\n\s*/g, ' ')
    .trim()
    .replace(/^\{Esc\}\s*/i, '');
  // No leading {Esc}: it would interrupt a working CLI. A half-typed draft just
  // gets the ping appended; the markers still let Quick Compact strip the ping.
  const words = [body || KEEP_WARM_DEFAULT_TEXT, ...(options.manager ? [KEEP_WARM_MANAGER_TEXT] : [])].join(' ');
  return `${HEARTBEAT_OPEN} ${words}${HEARTBEAT_CLOSE}`;
}
