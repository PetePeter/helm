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
export function countHiddenSessions(sessions: readonly Session[], factoryMembers: ReadonlySet<string> = new Set()): number {
  return sessions.filter(session => isHidden(session, factoryMembers)).length;
}

/**
 * The one hidden rule. A factory member is never hidden, whatever its flag says:
 * its factory tree, folded by collapsing its FM or SM, is where it lives.
 */
export function isHidden(session: Session, factoryMembers: ReadonlySet<string>): boolean {
  return !session.remote && !!session.hidden && !factoryMembers.has(session.id);
}

/** The list footer's link text, or null when there is nothing to reveal. */
export function hiddenFooterLabel(hiddenCount: number, showing: boolean): string | null {
  if (hiddenCount <= 0) return null;
  return `${showing ? 'Hide' : 'Show'} hidden (${hiddenCount})`;
}
