/**
 * The Session List's hidden-session footer link — pure, no DOM.
 *
 * Kept out of session-groups.ts on purpose: the bootstrap tests replace that
 * module wholesale, and the sessions store imports this at load.
 */

import type { Session } from './state.js';

/**
 * Hidden local sessions. Counts the active one too: it stays visible
 * regardless, but excluding it made "only hidden session is active" read as
 * nothing hidden, so the footer link vanished and could not be toggled back.
 */
export function countHiddenSessions(sessions: readonly Session[]): number {
  return sessions.filter(session => !session.remote && session.hidden).length;
}

/** The list footer's link text, or null when there is nothing to reveal. */
export function hiddenFooterLabel(hiddenCount: number, showing: boolean): string | null {
  if (hiddenCount <= 0) return null;
  return `${showing ? 'Hide' : 'Show'} hidden (${hiddenCount})`;
}
