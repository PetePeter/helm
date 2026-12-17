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

/** The last sign of life: a prompt, output, or the spawn itself. */
function lastActiveAt(session: SessionInfo): number {
  return Math.max(session.lastPromptAt ?? 0, session.lastOutputAt ?? 0, session.createdAt ?? 0);
}

/** One pass: close every idle SM with no team; returns the ids closed. */
export async function closeIdleSequenceManagers(deps: IdleSmDeps): Promise<string[]> {
  const sessions = deps.sessions();
  const now = deps.now();
  const closed: string[] = [];
  for (const sm of sessions) {
    if (sm.factoryRoleId !== SEQUENCE_MANAGER_ROLE_ID || !sm.factoryId || sm.activityLevel === 'active') continue;
    if (now - lastActiveAt(sm) < IDLE_SM_CLOSE_AFTER_MS) continue;
    if (sessions.some(other => other.createdBySessionId === sm.id)) continue;
    try {
      await deps.close(sm.id);
    } catch (error) {
      logger.info(`[FactoryIdleSm] Not closing idle ${sm.name} (${sm.id}): ${error}`);
      continue;
    }
    closed.push(sm.id);
    logger.info(`[FactoryIdleSm] Closed ${sm.name} (${sm.id}): no workers or reviewers, idle ${Math.round((now - lastActiveAt(sm)) / 60_000)} min`);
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
  const timer = setInterval(() => { void closeIdleSequenceManagers(deps).catch(error => logger.warn(`[FactoryIdleSm] Pass failed: ${error}`)); }, IDLE_SM_CHECK_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
