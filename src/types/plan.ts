/**
 * Types for Directory Plans.
 * Per-directory acyclic directed graph of work items with dependency tracking.
 */

/** Lifecycle status of a plan item.
 * - planning: initial state, may be blocked by dependencies
 * - ready: all dependencies satisfied, ready for agent to pick up (computed state, not set directly)
 * - coding: agent is actively working on it
 * - review: awaiting human review before completion
 * - blocked: unable to proceed (requires mandatory stateInfo reason)
 * - done: completed (only reachable via plan_complete endpoint)
 */
export const PLAN_STATUSES = ['planning', 'ready', 'coding', 'review', 'blocked', 'done', 'suggested'] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

/** States exposed by generic state-setting APIs. Suggestions use dedicated triage operations. */
export const SETTABLE_PLAN_STATUSES = ['planning', 'ready', 'coding', 'review', 'blocked'] as const;
export type SettablePlanStatus = (typeof SETTABLE_PLAN_STATUSES)[number];

export function isSettablePlanStatus(status: string): status is SettablePlanStatus {
  return (SETTABLE_PLAN_STATUSES as readonly string[]).includes(status);
}

export function isPlanStatus(value: unknown): value is PlanStatus {
  return typeof value === 'string' && PLAN_STATUSES.includes(value as PlanStatus);
}

/** Type classification for a plan item. */
export type PlanType = 'bug' | 'feature' | 'research';

/** T-shirt effort estimate for a plan item. */
export const PLAN_SIZES = ['S', 'M', 'L', 'XL'] as const;
export type PlanSize = (typeof PLAN_SIZES)[number];

/** Effort each size stands for — shown beside the size and given to AIs choosing one. */
export const PLAN_SIZE_EFFORT: Record<PlanSize, string> = {
  S: '<30m',
  M: '30m-2h',
  L: '2-5h',
  XL: '5h+',
};

export function isPlanSize(value: unknown): value is PlanSize {
  return typeof value === 'string' && (PLAN_SIZES as readonly string[]).includes(value);
}

/** What an operator task is following: the builder, the plan it works, what it waits on. */
export interface PlanTask {
  builderSessionId?: string;
  watchPlanId?: string;
  waitingOn?: string;
  /** "off" when the user cancelled this task's check timer — Helm never re-arms it. */
  checks?: string;
}

/** A session's ordered membership and the time it joined a plan. Array order is seniority. */
export interface PlanSessionClaim {
  sessionId: string;
  claimedAt: number;
}

/** Who asked for the huddle on a plan, and why. A huddle its manager started unasked has none. */
export interface PlanHuddleReason {
  /** The session that asked. */
  askedBy: string;
  /** Its name then, for when it is gone. */
  name: string;
  why: string;
  at: number;
}

/** A single plan item (node in the DAG). */
export interface FactoryReview {
  reviewerId: string;
  workerId: string;
  verdict?: 'pass' | 'fail';
  details?: string;
}

export interface PlanItem {
  factoryReview?: FactoryReview;
  /** Unique identifier (UUID v4) */
  id: string;
  /** Human-readable stable identifier for UI/MCP references (for example, P-0007). */
  humanId?: string;
  /** First-class owning project identity. */
  projectId?: string;
  /** Directory this plan belongs to */
  dirPath: string;
  /** Short title displayed on the node */
  title: string;
  /** Longer description / prompt content */
  description: string;
  /** Current lifecycle status */
  status: PlanStatus;
  /** Set when a suggested plan is rejected and archived. */
  rejectedAt?: number;
  /** Optional user supplied explanation for rejecting a suggestion. */
  rejectionReason?: string;
  /** Extra context for blocked/question states */
  stateInfo?: string;
  /** Documentation of what was accomplished when completing this plan (required by plan_complete) */
  completionNotes?: string;
  /** Type classification: bug, feature, or research */
  type?: PlanType;
  /** T-shirt effort estimate (see PLAN_SIZE_EFFORT). */
  size?: PlanSize;
  /** Optional first-class sequence/swimlane membership. */
  sequenceId?: string;
  /** Present when this plan is an operator task (see src/session/operator-tasks.ts). */
  task?: PlanTask;
  /** Session that has claimed this plan. Set by session_plan_claim. Cleared on done. */
  sessionId?: string;
  /** All sessions working this plan, oldest first. The first entry is the legacy sessionId lead. */
  sessionClaims?: PlanSessionClaim[];
  /** Set when a requested huddle starts; gone once fewer than two sessions are on the plan. */
  huddle?: PlanHuddleReason;
  /** Creation timestamp */
  createdAt: number;
  /** Timestamp when the current lifecycle status last changed. */
  stateUpdatedAt?: number;
  /** Last update timestamp */
  updatedAt: number;
  /** Set when a Clear action archived the plan: hidden from planning, still found by id / P-number. */
  archivedAt?: number;
}

/** One plan status change, as appended to plan-history.jsonl. `from` is null at creation. */
export interface PlanTransition {
  reviewVerdict?: 'pass' | 'fail';
  reviewerId?: string;
  reviewDetails?: string;
  planId: string;
  humanId?: string;
  dirPath: string;
  sequenceId?: string;
  /** Session holding the plan at the moment of the change. */
  sessionId?: string;
  /** CLI type of that session, stamped by the recorder (model proxy). */
  cliType?: string;
  from: PlanStatus | null;
  to: PlanStatus;
  at: number;
}

/** A dependency edge: fromId (blocker) must be done before toId (blocked) can start. */
export interface PlanDependency {
  /** The blocker item ID */
  fromId: string;
  /** The blocked item ID */
  toId: string;
}

/** A first-class wrapper for a larger mission spanning multiple plan nodes. */
export interface PlanSequence {
  /** Unique identifier (UUID v4). */
  id: string;
  /** First-class owning project identity. */
  projectId?: string;
  /** Directory this sequence belongs to. */
  dirPath: string;
  /** Short name displayed on the swimlane. */
  title: string;
  /** Stable mission statement for the sequence. */
  missionStatement: string;
  /** Display order among sequences in the same directory. */
  order: number;
  /** Creation timestamp. */
  createdAt: number;
  /** Last update timestamp. */
  updatedAt: number;
  /** Set when a Clear action archived the sequence: hidden from planning, still found by id. */
  archivedAt?: number;
}

/** All plan data for a single directory. */
export interface DirectoryPlan {
  dirPath: string;
  items: PlanItem[];
  dependencies: PlanDependency[];
  sequences?: PlanSequence[];
}

/**
 * Get the display title for a plan item with type prefix.
 * - If type is undefined, returns title unchanged.
 * - If title already starts with the appropriate prefix, no double-prefix.
 * - Otherwise, prepends [B], [F], or [R] based on type.
 */
export function getDisplayTitle(title: string, type?: PlanType): string {
  if (!type) return title;

  const prefixMap = { bug: '[B]', feature: '[F]', research: '[R]' };
  const prefix = prefixMap[type];

  // Check if already prefixed
  if (title.startsWith(prefix)) return title;

  return `${prefix} ${title}`;
}

/**
 * Compute whether a plan item is startable (all dependencies satisfied).
 * A plan is startable if:
 * - It has no blocking dependencies, OR
 * - All items it depends on are done
 *
 * Note: This is a computed property, not stored as a state.
 * The actual status should be 'ready' when isStartable returns true for non-active items.
 */
export function isStartable(item: PlanItem, allDeps: PlanDependency[], allItems: PlanItem[]): boolean {
  if (item.status === 'suggested') return false;

  const blockers = allDeps
    .filter(d => d.toId === item.id)
    .map(d => allItems.find(x => x.id === d.fromId))
    .filter(Boolean);

  if (blockers.length === 0) return true;
  return blockers.every(b => b!.status === 'done');
}

/**
 * Filter preset for plan listing endpoints.
 * - all:       every item, including done
 * - active:    every non-done item, including suggested plans
 * - startable: unclaimed, non-done items whose precursors are all done (or have none)
 */
export type PlanFilter = 'all' | 'active' | 'startable';

/** Apply a {@link PlanFilter} preset to a set of plan items. */
export function filterPlanItems(
  items: PlanItem[],
  deps: PlanDependency[],
  filter: PlanFilter,
): PlanItem[] {
  switch (filter) {
    case 'all':
      return items;
    case 'active':
      return items.filter(i => i.status !== 'done');
    case 'startable':
      return items.filter(i => i.status !== 'done' && !i.sessionId && !i.sessionClaims?.length && isStartable(i, deps, items));
  }
}
