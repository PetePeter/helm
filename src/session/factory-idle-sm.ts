/**
 * A sequence manager with no live team (no worker or reviewer it spawned) that has been idle an
 * hour holds a CLI and its context for nothing: Helm closes it and tells its factory manager, which
 * respawns one with factory_spawn when the sequence has work again (the user's call). A close the
 * close gate refuses (a legacy S- branch still in its worktree) is left alone.
 */
import type { SessionInfo } from '../types/session.js';
import { FACTORY_MANAGER_ROLE_ID, SEQUENCE_MANAGER_ROLE_ID } from './role-manager.js';
import { logger } from '../utils/logger.js';

export const IDLE_SM_CLOSE_AFTER_MS = 60 * 60_000;
export const IDLE_SM_CHECK_MS = 5 * 60_000;

export interface IdleSmDeps {
  sessions(): SessionInfo[];
  close(sessionId: string): Promise<unknown>;
  notify(sessionId: string, text: string): Promise<unknown>;
  now(): number;
}

/**
 * Idle is measured from when the SM last had a team, not from its prompt or output clock: Helm's own
 * worker check and keep-warm pings move those every half hour, so they would keep it alive forever.
 * `teamlessSince` is per process: a restart starts the hour again, which only errs toward keeping it.
 */
export async function closeIdleSequenceManagers(deps: IdleSmDeps, teamlessSince: Map<string, number> = new Map()): Promise<string[]> {
  const sessions = deps.sessions();
  const now = deps.now();
  const closed: string[] = [];
  for (const id of teamlessSince.keys()) if (!sessions.some(s => s.id === id)) teamlessSince.delete(id);
  for (const sm of sessions) {
    if (sm.factoryRoleId !== SEQUENCE_MANAGER_ROLE_ID || !sm.factoryId) continue;
    if (sessions.some(other => other.createdBySessionId === sm.id)) { teamlessSince.delete(sm.id); continue; }
    const since = teamlessSince.get(sm.id) ?? Math.max(now, sm.createdAt ?? 0);
    teamlessSince.set(sm.id, since);
    if (sm.activityLevel === 'active' || now - since < IDLE_SM_CLOSE_AFTER_MS) continue;
    try {
      await deps.close(sm.id);
    } catch (error) {
      logger.info(`[FactoryIdleSm] Not closing idle ${sm.name} (${sm.id}): ${error}`);
      continue;
    }
    closed.push(sm.id);
    teamlessSince.delete(sm.id);
    logger.info(`[FactoryIdleSm] Closed ${sm.name} (${sm.id}): no workers or reviewers for ${Math.round((now - since) / 60_000)} min`);
    const fm = sessions.find(s => s.factoryId === sm.factoryId && s.factoryRoleId === FACTORY_MANAGER_ROLE_ID);
    if (fm) {
      await deps.notify(fm.id, `[Helm] Closed idle sequence manager "${sm.name}"${sm.factorySequenceId ? ` (sequence ${sm.factorySequenceId})` : ''}: no workers or reviewers and idle an hour. Respawn one with factory_spawn (roleId sequence-manager) when its sequence has work.`)
        .catch(error => logger.warn(`[FactoryIdleSm] Could not tell ${fm.name} about ${sm.name}: ${error}`));
    }
  }
  return closed;
}

/** Run a pass every IDLE_SM_CHECK_MS; returns the stop function. */
export function attachIdleSequenceManagerReaper(deps: IdleSmDeps): () => void {
  const teamlessSince = new Map<string, number>();
  const timer = setInterval(() => { void closeIdleSequenceManagers(deps, teamlessSince).catch(error => logger.warn(`[FactoryIdleSm] Pass failed: ${error}`)); }, IDLE_SM_CHECK_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
