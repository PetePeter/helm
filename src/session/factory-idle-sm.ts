/**
 * A sequence manager with no live team (no worker or reviewer it spawned) for an hour may be holding
 * a CLI and its context for nothing, or may be running a background task Helm cannot see. So Helm
 * never closes it: it asks the SM, which closes itself (after telling its factory manager) when it is
 * done, or ignores the ask and is asked again an hour later (the user's call).
 */
import type { SessionInfo } from '../types/session.js';
import { SEQUENCE_MANAGER_ROLE_ID } from './role-manager.js';
import { logger } from '../utils/logger.js';

export const IDLE_SM_ASK_AFTER_MS = 60 * 60_000;
export const IDLE_SM_CHECK_MS = 5 * 60_000;

export const IDLE_SM_ASK_TEXT = '[Helm] You have had no workers or reviewers for an hour. If nothing of yours is still running '
  + '(background task, test run, a wait on a reply) and your sequence has no work to start now, tell your factory manager '
  + 'in one line that you are closing, then call session_close on your own session. Otherwise ignore this; Helm asks again in an hour.';

export interface IdleSmDeps {
  sessions(): SessionInfo[];
  notify(sessionId: string, text: string): Promise<unknown>;
  now(): number;
}

/**
 * Idle is measured from when the SM last had a team, not from its prompt or output clock: Helm's own
 * worker check and keep-warm pings move those every half hour, so they would never trip.
 * `teamlessSince` is per process: a restart starts the hour again.
 */
export async function askIdleSequenceManagers(deps: IdleSmDeps, teamlessSince: Map<string, number> = new Map()): Promise<string[]> {
  const sessions = deps.sessions();
  const now = deps.now();
  const asked: string[] = [];
  for (const id of teamlessSince.keys()) if (!sessions.some(s => s.id === id)) teamlessSince.delete(id);
  for (const sm of sessions) {
    if (sm.factoryRoleId !== SEQUENCE_MANAGER_ROLE_ID || !sm.factoryId) continue;
    if (sessions.some(other => other.createdBySessionId === sm.id)) { teamlessSince.delete(sm.id); continue; }
    const since = teamlessSince.get(sm.id) ?? Math.max(now, sm.createdAt ?? 0);
    teamlessSince.set(sm.id, since);
    if (sm.activityLevel === 'active' || now - since < IDLE_SM_ASK_AFTER_MS) continue;
    teamlessSince.set(sm.id, now);
    asked.push(sm.id);
    logger.info(`[FactoryIdleSm] Asked idle ${sm.name} (${sm.id}) whether to close: no team for ${Math.round((now - since) / 60_000)} min`);
    await deps.notify(sm.id, IDLE_SM_ASK_TEXT).catch(error => logger.warn(`[FactoryIdleSm] Could not ask ${sm.name}: ${error}`));
  }
  return asked;
}

/** Run a pass every IDLE_SM_CHECK_MS; returns the stop function. */
export function attachIdleSequenceManagerReaper(deps: IdleSmDeps): () => void {
  const teamlessSince = new Map<string, number>();
  const timer = setInterval(() => { void askIdleSequenceManagers(deps, teamlessSince).catch(error => logger.warn(`[FactoryIdleSm] Pass failed: ${error}`)); }, IDLE_SM_CHECK_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
