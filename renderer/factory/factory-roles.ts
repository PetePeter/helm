/**
 * Factory member roles as the renderer understands them.
 *
 * The wire type keeps `roleId` a plain string so a backend that grows a new role
 * never breaks the pane; an unknown role renders as an ad-hoc member instead of
 * disappearing.
 */

import type { FactorySessionView } from './factory-navigator.js';

export type FactoryRoleId = 'factory-manager' | 'sequence-manager' | 'worker' | 'reviewer' | 'investigator' | 'adhoc';

export type FactoryRoleTone = 'fm' | 'sm' | 'worker' | 'reviewer' | 'investigator' | 'adhoc';

export interface FactoryRoleInfo {
  /** Short badge text on the row. */
  tag: string;
  label: string;
  tone: FactoryRoleTone;
  /**
   * Managers talk to the user in Chat only: a manager has nothing useful in its
   * terminal, so clicking its row must never switch the main area to it.
   */
  opensChat: boolean;
  /** Managers own a subtree the user may want out of sight. */
  collapsible: boolean;
}

const ROLES: Readonly<Record<FactoryRoleId, FactoryRoleInfo>> = {
  'factory-manager': { tag: 'FM', label: 'Factory manager', tone: 'fm', opensChat: true, collapsible: true },
  'sequence-manager': { tag: 'SM', label: 'Sequence manager', tone: 'sm', opensChat: true, collapsible: true },
  worker: { tag: 'W', label: 'Worker', tone: 'worker', opensChat: false, collapsible: false },
  reviewer: { tag: 'R', label: 'Reviewer', tone: 'reviewer', opensChat: false, collapsible: false },
  investigator: { tag: 'I', label: 'Investigator', tone: 'investigator', opensChat: false, collapsible: false },
  adhoc: { tag: 'ADHOC', label: 'Ad-hoc session', tone: 'adhoc', opensChat: false, collapsible: false },
};

export function factoryRole(roleId: string): FactoryRoleInfo {
  return Object.prototype.hasOwnProperty.call(ROLES, roleId) ? ROLES[roleId as FactoryRoleId] : ROLES.adhoc;
}

/**
 * Where opening a member leads: managers talk to the user in Chat only, everyone
 * else opens where its work happens. The ONE rule behind the tree row, the board
 * card and the Session List (sessionPrimaryView).
 */
export function memberPrimaryView(role: FactoryRoleInfo): FactorySessionView {
  return role.opensChat ? 'chat' : 'terminal';
}
