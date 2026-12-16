/**
 * Factory keep-warm toggles (P-2598): a factory keeps its managers and/or its workers warm
 * through the ordinary per-session switch (session.keepWarm, see keep-warmer.ts). Applied at
 * spawn, and to live members only when a toggle actually flips, so a per-session choice the
 * user made afterwards survives unrelated factory edits.
 */
import type { Factory } from '../types/factory.js';
import type { SessionInfo } from '../types/session.js';
import type { FactoryKeepWarmChange, KeepWarmGroup } from './factory-manager.js';
import { ADHOC_ROLE_ID, FACTORY_MANAGER_ROLE_ID, SEQUENCE_MANAGER_ROLE_ID } from './role-manager.js';
import { logger } from '../utils/logger.js';

type Sessions = {
  getAllSessions(): SessionInfo[];
  updateSession(id: string, patch: Partial<SessionInfo>): unknown;
};

/** The toggle a role follows; null for no role (an attached ad hoc session is nobody's to warm). */
export function keepWarmGroupOf(roleId: string | undefined): KeepWarmGroup | null {
  if (!roleId || roleId === ADHOC_ROLE_ID) return null;
  return roleId === FACTORY_MANAGER_ROLE_ID || roleId === SEQUENCE_MANAGER_ROLE_ID ? 'managers' : 'workers';
}

function toggleOf(factory: Factory, group: KeepWarmGroup): boolean {
  return (group === 'managers' ? factory.keepWarmManagers : factory.keepWarmWorkers) === true;
}

/** A new member: warm it when its group's toggle is on. Off leaves the session as it is. */
export function applyKeepWarmOnSpawn(sessions: Sessions, factory: Factory, session: Pick<SessionInfo, 'id' | 'name'>, roleId: string | undefined): void {
  const group = keepWarmGroupOf(roleId);
  if (!group || !toggleOf(factory, group)) return;
  sessions.updateSession(session.id, { keepWarm: true });
  logger.info(`[Factory] ${factory.name}: keep-warm on for ${session.name} (${session.id}, ${roleId}): spawned with keep ${group} warm on`);
}

/** A toggle flipped: every live member of that group follows it. */
export function applyKeepWarmChange(sessions: Sessions, change: FactoryKeepWarmChange): void {
  const { factory, group, on } = change;
  for (const session of sessions.getAllSessions()) {
    if (session.factoryId !== factory.id || keepWarmGroupOf(session.factoryRoleId) !== group) continue;
    if ((session.keepWarm === true) === on) continue;
    sessions.updateSession(session.id, { keepWarm: on ? true : undefined });
    logger.info(`[Factory] ${factory.name}: keep-warm ${on ? 'on' : 'off'} for ${session.name} (${session.id}, ${session.factoryRoleId}): user switched keep ${group} warm ${on ? 'on' : 'off'}`);
  }
}
