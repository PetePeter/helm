/**
 * Pure view-model for the Factory board: the factory's plans laid out as one lane
 * per sequence, with a card per plan in the stage column it has reached.
 *
 * Built from existing and derived data only (FactoryNode + plan store). The stage
 * is derived from the plan's Helm status plus which member holds it, so the rules
 * live here, testable against plain data, never in a template.
 */

import type { FactoryNode, MemberNode } from '../../src/types/factory.js';
import type { PlanItem, PlanSequence } from '../../src/types/plan.js';
import { allMembers, type FactoryTreeRow } from './factory-tree.js';
import { factoryRole } from './factory-roles.js';

export const BOARD_STAGES = ['queued', 'inProgress', 'review', 'ready', 'merged'] as const;
export type BoardStage = typeof BOARD_STAGES[number];

export const BOARD_STAGE_LABELS: Readonly<Record<BoardStage, string>> = {
  queued: 'Queued',
  inProgress: 'In progress',
  review: 'Review',
  ready: 'Ready to merge',
  merged: 'Merged',
};

/**
 * Column widths never squash below a readable minimum: a pane narrower than the
 * board scrolls instead. The sequence column is sticky while scrolling sideways.
 */
export const BOARD_SEQUENCE_MIN_PX = 220;
export const BOARD_STAGE_MIN_PX = 200;

/** The board's `grid-template-columns`: the sequence head, then one column per stage. */
export function boardGridColumns(): string {
  return `minmax(${BOARD_SEQUENCE_MIN_PX}px, 1.2fr) repeat(${BOARD_STAGES.length}, minmax(${BOARD_STAGE_MIN_PX}px, 1fr))`;
}

export interface BoardCard {
  plan: PlanItem;
  stage: BoardStage;
  blocked: boolean;
  /** The member working the plan (a reviewer wins over a worker in Review), as a row the card can render. */
  owner?: FactoryTreeRow;
}

export interface BoardLane {
  /** The sequence id, or UNASSIGNED_LANE for plans a member holds outside any sequence. */
  id: string;
  title: string;
  manager?: FactoryTreeRow;
  columns: Record<BoardStage, BoardCard[]>;
  total: number;
  merged: number;
}

export interface FactoryBoard {
  lanes: BoardLane[];
  /** Ad hoc sessions attached to the factory (roots that are not the manager). */
  attached: FactoryTreeRow[];
  isEmpty: boolean;
  /** There is work on the floor and every card of it has merged. */
  allDone: boolean;
}

export const UNASSIGNED_LANE = 'unassigned';

/** A standalone row for a member shown outside the tree: no nesting, nothing to collapse. */
export function memberRow(member: MemberNode): FactoryTreeRow {
  return { member, role: factoryRole(member.roleId), depth: 0, collapsible: false, collapsed: false, hiddenCount: 0 };
}

/**
 * The plans the board shows. A factory is made of its sequences: every plan in a
 * sequence that some member's plan belongs to (queued ones included), plus plans a
 * member holds directly that have no sequence. Unrelated project plans never appear.
 */
export function selectFactoryPlans(members: readonly MemberNode[], held: readonly PlanItem[], dirPlans: readonly PlanItem[]): PlanItem[] {
  const heldIds = new Set(allMembers(members).map(m => m.planId).filter((id): id is string => !!id));
  const mine = held.filter(plan => heldIds.has(plan.id));
  const sequenceIds = new Set(mine.map(plan => plan.sequenceId).filter((id): id is string => !!id));
  const byId = new Map<string, PlanItem>();
  for (const plan of [...dirPlans, ...mine]) {
    if (plan.status === 'suggested') continue;
    if (plan.sequenceId ? sequenceIds.has(plan.sequenceId) : heldIds.has(plan.id)) byId.set(plan.id, plan);
  }
  return [...byId.values()];
}

/**
 * Where a plan stands on the floor.
 *
 * - done: a worker still holding the plan means its branch has not merged yet → Ready to merge;
 *   otherwise Merged.
 *   TODO(S5): replace both with the merge-log state; Helm has no merge record yet.
 * - review status, or a reviewer on the plan → Review
 * - coding status, or a worker on the plan → In progress
 * - anything else (planning / ready / blocked) → Queued
 */
export function boardStage(plan: PlanItem, holders: readonly MemberNode[]): BoardStage {
  const roles = new Set(holders.map(m => factoryRole(m.roleId).tone));
  if (plan.status === 'done') return roles.has('worker') ? 'ready' : 'merged';
  if (plan.status === 'review' || roles.has('reviewer')) return 'review';
  if (plan.status === 'coding' || roles.has('worker')) return 'inProgress';
  return 'queued';
}

function emptyColumns(): Record<BoardStage, BoardCard[]> {
  return { queued: [], inProgress: [], review: [], ready: [], merged: [] };
}

function ownerOf(holders: readonly MemberNode[], stage: BoardStage): MemberNode | undefined {
  const tone = (m: MemberNode) => factoryRole(m.roleId).tone;
  return (stage === 'review' ? holders.find(m => tone(m) === 'reviewer') : undefined)
    ?? holders.find(m => tone(m) === 'worker')
    ?? holders[0];
}

/** The SM whose subtree holds a plan of the sequence: the lane's head. */
function managerOf(members: readonly MemberNode[], planIds: ReadonlySet<string>): MemberNode | undefined {
  return allMembers(members).find(m =>
    factoryRole(m.roleId).tone === 'sm' && allMembers([m]).some(d => d.planId && planIds.has(d.planId)));
}

export function buildFactoryBoard(
  factory: FactoryNode,
  plans: readonly PlanItem[],
  sequences: readonly PlanSequence[],
): FactoryBoard {
  const members = allMembers(factory.members);
  const holdersOf = (planId: string) => members.filter(m => m.planId === planId);

  const grouped = new Map<string, PlanItem[]>();
  for (const plan of plans) {
    const key = plan.sequenceId ?? UNASSIGNED_LANE;
    grouped.set(key, [...grouped.get(key) ?? [], plan]);
  }

  const order = new Map(sequences.map(seq => [seq.id, seq]));
  const keys = [...grouped.keys()].sort((a, b) =>
    (a === UNASSIGNED_LANE ? 1 : 0) - (b === UNASSIGNED_LANE ? 1 : 0)
    || (order.get(a)?.order ?? Infinity) - (order.get(b)?.order ?? Infinity));

  const lanes = keys.map((key): BoardLane => {
    const lanePlans = grouped.get(key)!;
    const columns = emptyColumns();
    for (const plan of lanePlans) {
      const holders = holdersOf(plan.id);
      const stage = boardStage(plan, holders);
      const owner = ownerOf(holders, stage);
      columns[stage].push({ plan, stage, blocked: plan.status === 'blocked', owner: owner && memberRow(owner) });
    }
    const manager = key === UNASSIGNED_LANE ? undefined : managerOf(factory.members, new Set(lanePlans.map(p => p.id)));
    return {
      id: key,
      title: key === UNASSIGNED_LANE ? 'Unassigned' : order.get(key)?.title ?? 'Sequence',
      manager: manager && memberRow(manager),
      columns,
      total: lanePlans.length,
      merged: columns.merged.length,
    };
  });

  const attached = factory.members.filter(m => factoryRole(m.roleId).tone === 'adhoc').map(memberRow);
  const total = lanes.reduce((sum, lane) => sum + lane.total, 0);
  const merged = lanes.reduce((sum, lane) => sum + lane.merged, 0);
  return {
    lanes,
    attached,
    isEmpty: total === 0 && attached.length === 0,
    allDone: total > 0 && merged === total,
  };
}

/**
 * A card's terminal preview stays hidden so the floor reads at a glance. It
 * shows while the pointer is over the card, or while focus is inside it (so the
 * gamepad and keyboard reach it too), and only for a running owner.
 */
export function cardPreviewVisible(card: BoardCard, state: { hovered: boolean; focused: boolean; ownerLive: boolean }): boolean {
  return !!card.owner && state.ownerLive && (state.hovered || state.focused);
}
