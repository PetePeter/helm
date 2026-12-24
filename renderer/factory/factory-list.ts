/**
 * The factory tree as it appears inside the Session List: one group per factory
 * whose rows are the live members in tree order, plus the list filter.
 *
 * Pure and DOM-free. The tree rules (what collapses, who is asking) stay in
 * factory-tree.ts; this module only maps them onto session-list groups so the
 * list, the nav walk and the gamepad all read the same rows.
 */

import type { FactoryNode } from '../../src/types/factory.js';
import type { Session } from '../state.js';
import { liveHuddles, type ListHuddle } from './huddle-list.js';
import { allMembers, flattenFactoryTree, indexSessions, selectPendingBanner, type PendingBanner } from './factory-tree.js';
import { memberPrimaryView, type FactoryRoleInfo } from './factory-roles.js';
import type { FactorySessionView } from './factory-navigator.js';

/** Nav/collapse key of a factory group; prefixed so it can never collide with a directory path. */
export function factoryGroupKey(factoryId: string): string {
  return `factory:${factoryId}`;
}

export interface FactoryRowMeta {
  depth: number;
  role: FactoryRoleInfo;
  collapsible: boolean;
  collapsed: boolean;
  hiddenCount: number;
  /** The role is only partly (or not) enforced on this member's CLI. */
  enforcement?: 'partial' | 'none';
}

export interface FactoryGroupInfo {
  factoryId: string;
  /** Per live member session id, in the order the group lists them. */
  rows: ReadonlyMap<string, FactoryRowMeta>;
  /** Set only while the factory is collapsed: the expanded tree shows the asker itself. */
  pending: PendingBanner | null;
  /** Plans with several workers: each is one item of the list (listEntries). */
  huddles: ListHuddle[];
}

export interface FactoryListGroup {
  dirPath: string;
  displayName: string;
  sessions: Session[];
  collapsed: boolean;
  kind: 'factory';
  groupId: string;
  factory: FactoryGroupInfo;
}

/** Every session that belongs to a factory, so it leaves its folder/runtime group. */
export function claimedFactorySessionIds(factories: readonly FactoryNode[]): Set<string> {
  return new Set(factories.flatMap(factory => allMembers(factory.members).map(member => member.sessionId)));
}

/**
 * One group per factory. A member without a live session has no card to show
 * and is skipped; its children still appear at their own depth.
 */
export function buildFactoryGroups(
  factories: readonly FactoryNode[],
  sessions: readonly Session[],
  /** Collapsed group keys (factoryGroupKey); a factory absent here is expanded. */
  collapsedGroups: ReadonlySet<string>,
  /** Collapsed manager session ids. */
  collapsedMembers: ReadonlySet<string>,
): FactoryListGroup[] {
  const byId = new Map(sessions.map(session => [session.id, session]));
  const index = indexSessions(sessions);
  return factories.map(factory => {
    const key = factoryGroupKey(factory.id);
    const collapsed = collapsedGroups.has(key);
    const rows = new Map<string, FactoryRowMeta>();
    const members: Session[] = [];
    for (const row of flattenFactoryTree(factory.members, collapsedMembers)) {
      const session = byId.get(row.member.sessionId);
      if (!session) continue;
      members.push(session);
      rows.set(session.id, {
        depth: row.depth,
        role: row.role,
        collapsible: row.collapsible,
        collapsed: row.collapsed,
        hiddenCount: row.hiddenCount,
        enforcement: row.member.roleEnforcement,
      });
    }
    return {
      dirPath: key,
      displayName: factory.name,
      sessions: members,
      collapsed,
      kind: 'factory' as const,
      groupId: factory.id,
      factory: {
        factoryId: factory.id,
        rows,
        pending: collapsed ? selectPendingBanner(factory, index) : null,
        huddles: liveHuddles(factory.huddles ?? [], byId),
      },
    };
  });
}

export type SessionPrimaryView = FactorySessionView;

/**
 * Where a session list row leads. Factory managers talk to the user in Chat
 * only, so their row never opens (or auto-selects) a terminal. The one rule
 * behind click, gamepad A and D-pad auto-select.
 */
export function sessionPrimaryView(
  groups: ReadonlyArray<{ factory?: FactoryGroupInfo }>,
  sessionId: string,
): SessionPrimaryView {
  const role = groups.map(group => group.factory?.rows.get(sessionId)?.role).find(found => !!found);
  return role ? memberPrimaryView(role) : 'terminal';
}

export type SessionListFilter = 'all' | 'factory' | 'normal';

/** Factory = factory groups only; Normal = everything else (members are never in other groups). */
export function applySessionListFilter<G extends { kind?: string }>(groups: readonly G[], filter: SessionListFilter): G[] {
  if (filter === 'all') return [...groups];
  return groups.filter(group => (group.kind === 'factory') === (filter === 'factory'));
}
