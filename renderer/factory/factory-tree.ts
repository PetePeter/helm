/**
 * Pure view-model for the Factory pane: the member tree flattened for rendering,
 * its join with the live session store, the pending-question banner and the
 * header quota meters.
 *
 * Kept free of Vue and Pinia so the rules (what collapses, which name wins, who
 * is "asking") are testable against plain data and cannot drift into the template.
 */

import type { FactoryNode, MemberNode } from '../../src/types/factory.js';
import type { ContextUsageSample, SessionContextUsageSnapshot, SessionEta, SessionMission } from '../../src/types/session.js';
import type { SessionQuotaUsageSnapshot } from '../../src/session/quota-usage.js';
import { isUsableQuotaUsage, quotaUsageLevel, SESSION_QUOTA_USAGE_MAX_AGE_MS } from '../../src/session/quota-usage.js';
import { formatSessionEta, type SessionEtaDisplay } from '../session-eta.js';
import { factoryRole, type FactoryRoleInfo } from './factory-roles.js';

// ---------------------------------------------------------------------------
// Tree
// ---------------------------------------------------------------------------

export interface FactoryTreeRow {
  member: MemberNode;
  role: FactoryRoleInfo;
  /** Nesting level; the pane indents a fixed step per level. */
  depth: number;
  /** A collapse toggle is shown: a manager that has children. */
  collapsible: boolean;
  collapsed: boolean;
  /** Members hidden beneath a collapsed row, for its "n hidden" hint. */
  hiddenCount: number;
}

function countDescendants(member: MemberNode): number {
  return member.children.reduce((total, child) => total + 1 + countDescendants(child), 0);
}

/**
 * Depth-first rows in reading order. A collapsed manager keeps its own row and
 * drops its whole subtree; collapse state is keyed by session id so it survives
 * the tree being rebuilt on every status push.
 */
export function flattenFactoryTree(members: readonly MemberNode[], collapsed: ReadonlySet<string>): FactoryTreeRow[] {
  const rows: FactoryTreeRow[] = [];
  const visit = (nodes: readonly MemberNode[], depth: number, seen: Set<string>): void => {
    for (const member of nodes) {
      // A repeated id would collide on the row key; the first occurrence wins.
      if (seen.has(member.sessionId)) continue;
      seen.add(member.sessionId);
      const role = factoryRole(member.roleId);
      const collapsible = role.collapsible && member.children.length > 0;
      const isCollapsed = collapsible && collapsed.has(member.sessionId);
      rows.push({
        member,
        role,
        depth,
        collapsible,
        collapsed: isCollapsed,
        hiddenCount: isCollapsed ? countDescendants(member) : 0,
      });
      if (!isCollapsed) visit(member.children, depth + 1, seen);
    }
  };
  visit(members, 0, new Set());
  return rows;
}

/** Every member in the tree regardless of collapse state. */
export function allMembers(members: readonly MemberNode[]): MemberNode[] {
  return members.flatMap(member => [member, ...allMembers(member.children)]);
}

// ---------------------------------------------------------------------------
// Session-store join
// ---------------------------------------------------------------------------

/** The slice of a store session the pane reads. */
export interface FactorySessionLike {
  id: string;
  name: string;
  cliType: string;
  contextUsage?: SessionContextUsageSnapshot;
  contextHistory?: ContextUsageSample[];
  quotaUsage?: SessionQuotaUsageSnapshot | null;
  mission?: SessionMission;
  eta?: SessionEta;
}

export interface MemberSessionView {
  /** The session exists in the store; false = closed or not yet adopted. */
  live: boolean;
  session: FactorySessionLike | undefined;
  /** The session's own current name wins, so a rename shows without a status push. */
  displayName: string;
  /** Raw level (`active` / `inactive` / `idle`); colour comes from state-colors. */
  activityLevel: string;
  mission: string | undefined;
  eta: SessionEtaDisplay | undefined;
}

export function indexSessions(sessions: readonly FactorySessionLike[]): Map<string, FactorySessionLike> {
  return new Map(sessions.map(session => [session.id, session]));
}

export function joinMemberSession(
  member: MemberNode,
  index: ReadonlyMap<string, FactorySessionLike>,
  /** Activity level per session id, as the main process reports it. */
  activityLevels: ReadonlyMap<string, string>,
  now: number,
): MemberSessionView {
  const session = index.get(member.sessionId);
  const mission = session?.mission?.text.trim();
  return {
    live: session !== undefined,
    session,
    displayName: session?.name?.trim() || member.name,
    // A session that is gone is idle, never "last seen active".
    activityLevel: session ? activityLevels.get(member.sessionId) ?? 'idle' : 'idle',
    mission: mission || undefined,
    eta: session?.eta ? formatSessionEta(session.eta, now) : undefined,
  };
}

// ---------------------------------------------------------------------------
// Pending question
// ---------------------------------------------------------------------------

export interface PendingBanner {
  /** The asker; the banner opens THIS session's Chat. */
  sessionId: string;
  roleTag: string;
  who: string;
  question: string;
  at: number;
  /** The asker's session exists, so its Chat can be opened. */
  askerLive: boolean;
  /** Open asks in the factory; the banner shows the oldest. */
  count: number;
}

/** Every session with an open ask (one per manager): each one's band is highlighted. */
export function askingSessionIds(factory: FactoryNode | undefined): Set<string> {
  return new Set((factory?.asks ?? []).map(ask => ask.sessionId).filter(Boolean));
}

/**
 * The banner for a factory's oldest open ask, or null when nobody is waiting.
 * With askingSessionIds, the only places the renderer reads `asks`, so the board and the list stay in step.
 *
 * The asker is named from the live session when it exists, else from the tree,
 * else by its role: the question must still be answerable if the asker was
 * dropped from `members` between two pushes.
 */
export function selectPendingBanner(
  factory: FactoryNode | undefined,
  index: ReadonlyMap<string, FactorySessionLike>,
): PendingBanner | null {
  const pending = factory?.asks?.[0];
  if (!factory || !pending?.sessionId) return null;
  const role = factoryRole(pending.roleId);
  const member = allMembers(factory.members).find(candidate => candidate.sessionId === pending.sessionId);
  const who = index.get(pending.sessionId)?.name?.trim() || member?.name || role.label;
  return {
    sessionId: pending.sessionId,
    roleTag: role.tag,
    who,
    question: pending.question.trim() || 'is waiting for you',
    at: pending.at,
    askerLive: index.has(pending.sessionId),
    count: factory.asks.length,
  };
}

// ---------------------------------------------------------------------------
// Quota meters
// ---------------------------------------------------------------------------

export interface QuotaMeter {
  key: 'fiveHour' | 'weekly';
  label: string;
  usedPercent: number;
  level: 'ok' | 'warn' | 'hot';
  resetsAtEpochMs: number;
}

export interface QuotaGroup {
  /** One subscription account per CLI type: its sessions share the window. */
  cliType: string;
  meters: QuotaMeter[];
}

/**
 * Quota windows for the CLIs the factory's members run on.
 *
 * Provider quota is shared by every session on one auth scope, so the freshest
 * reading per CLI type stands for all of them; stale readings are ignored the
 * same way the session row's ring ignores them.
 */
export function factoryQuotaGroups(
  members: readonly MemberNode[],
  index: ReadonlyMap<string, FactorySessionLike>,
  now: number,
): QuotaGroup[] {
  const freshest = new Map<string, SessionQuotaUsageSnapshot>();
  for (const member of allMembers(members)) {
    const session = index.get(member.sessionId);
    const quota = session?.quotaUsage;
    if (!session || !quota || !isUsableQuotaUsage(quota, now) || now - quota.measuredAtEpochMs > SESSION_QUOTA_USAGE_MAX_AGE_MS) continue;
    const current = freshest.get(session.cliType);
    if (!current || quota.measuredAtEpochMs > current.measuredAtEpochMs) freshest.set(session.cliType, quota);
  }
  return [...freshest].map(([cliType, quota]) => ({
    cliType,
    meters: (['fiveHour', 'weekly'] as const).map(key => ({
      key,
      label: key === 'fiveHour' ? '5h' : 'Week',
      usedPercent: Math.round(quota[key].usedPercent),
      level: quotaUsageLevel(quota[key].usedPercent),
      resetsAtEpochMs: quota[key].resetsAtEpochMs,
    })),
  }));
}
