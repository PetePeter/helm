/**
 * Pure view-model for the Factory board: the factory's plans laid out as one lane
 * per sequence, with a card per plan in the stage column it has reached.
 *
 * Built from existing and derived data only (FactoryNode + plan store). The stage
 * is derived from the plan's Helm status plus which member holds it, so the rules
 * live here, testable against plain data, never in a template.
 */

import type { FactoryEventKind, FactoryMerge, FactoryMergeConflict, FactoryMergeLanded, FactoryNode, FactoryPushState, MemberNode } from '../../src/types/factory.js';
import type { PlanItem, PlanSequence } from '../../src/types/plan.js';
import { askingSessionIds, type FactoryTreeRow } from './factory-tree.js';
import { allMembers, heldPlanIds, selectFactoryPlans } from '../../src/session/factory-sequences.js';

export { heldPlanIds, selectFactoryPlans };
import { factoryRole } from './factory-roles.js';

/**
 * The board's columns: live work only. Queued and done plans have no column;
 * they are the SM head's "Queued n" / "Done n" buttons, which open plan mode.
 */
export const BOARD_STAGES = ['inProgress', 'review', 'ready'] as const;
export type BoardStage = typeof BOARD_STAGES[number];
/** Where a plan stands: a board column, not started yet, or merged. */
export type PlanFloorStage = BoardStage | 'queued' | 'done';

export const BOARD_STAGE_LABELS: Readonly<Record<BoardStage, string>> = {
  inProgress: 'In progress',
  review: 'Review',
  ready: 'Ready to merge',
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
  /** Stable key: the plan id, or `session:<id>` for a worker with no plan. */
  key: string;
  /** Short label: the plan's P-id; absent for a worker with no plan. */
  ref?: string;
  title: string;
  /** Absent for a worker with no plan yet: live work is shown rather than hidden. */
  plan?: PlanItem;
  stage: PlanFloorStage;
  blocked: boolean;
  /** Files of the plan's open merge conflict: its branch did not land on the parent's. */
  conflict?: string[];
  /** The member working the plan (a reviewer wins over a worker in Review), as a row the card can render. */
  owner?: FactoryTreeRow;
}

export interface BoardLane {
  /** A band is an SM, keyed by its session id; a listed sequence no SM runs yet is keyed `seq:<id>`. */
  id: string;
  title: string;
  /** The SM's sequence, once one of its plans names it. */
  sequenceId?: string;
  /** The sequence is on the factory's list, so the band has the X that takes it off. */
  removable: boolean;
  /** Plans directory of the sequence, for "+N earlier" → Plans view. */
  dirPath?: string;
  /** Absent for a sequence handed to the factory that no SM runs yet. */
  manager?: FactoryTreeRow;
  /** The lane's SM has an open ask: its head cell is highlighted. */
  asking: boolean;
  /** Files of the open conflict that stopped the SM's branch landing on the target. */
  conflict?: string[];
  columns: Record<BoardStage, BoardCard[]>;
  /** Not started yet; shown only as the head's "Queued n" button. */
  queued: BoardCard[];
  /** Merged; shown only as the head's "Done n" button. */
  done: BoardCard[];
  total: number;
}

export interface FactoryBoard {
  lanes: BoardLane[];
  /** Ad hoc sessions attached to the factory (roots that are not the manager). */
  attached: FactoryTreeRow[];
  isEmpty: boolean;
  /** There is work on the floor and all of it has merged. */
  allDone: boolean;
  /** Something has merged into the target branch: an empty floor is clear, not unstarted. Events alone do not count — they begin before any landing. */
  hasLanded: boolean;
}

/** A standalone row for a member shown outside the tree: no nesting, nothing to collapse. */
export function memberRow(member: MemberNode): FactoryTreeRow {
  return { member, role: factoryRole(member.roleId), depth: 0, collapsible: false, collapsed: false, hiddenCount: 0 };
}

/**
 * Where a plan stands on the floor.
 *
 * - done: a finished worker holds its slot until merged → Ready to merge, until the merge log
 *   records its branch (or the worker is gone, which factory_merge does) → done.
 * - review status, or a reviewer on the plan → Review
 * - coding status, or a worker on the plan → In progress
 * - anything else (planning / ready / blocked) → Queued
 */
export function boardStage(plan: PlanItem, holders: readonly MemberNode[], merged = false): PlanFloorStage {
  const roles = new Set(holders.map(m => factoryRole(m.roleId).tone));
  if (plan.status === 'done') return roles.has('worker') && !merged ? 'ready' : 'done';
  if (plan.status === 'review' || roles.has('reviewer')) return 'review';
  if (plan.status === 'coding' || roles.has('worker')) return 'inProgress';
  return 'queued';
}

function emptyColumns(): Record<BoardStage, BoardCard[]> {
  return { inProgress: [], review: [], ready: [] };
}

function ownerOf(holders: readonly MemberNode[], stage: PlanFloorStage): MemberNode | undefined {
  const tone = (m: MemberNode) => factoryRole(m.roleId).tone;
  return (stage === 'review' ? holders.find(m => tone(m) === 'reviewer') : undefined)
    ?? holders.find(m => tone(m) === 'worker')
    ?? holders[0];
}

function planCard(plan: PlanItem, holders: readonly MemberNode[], merged: boolean, conflict: string[] | undefined): BoardCard {
  const stage = boardStage(plan, holders, merged);
  const owner = ownerOf(holders, stage);
  return {
    key: plan.id,
    ref: plan.humanId ?? plan.id.slice(0, 8),
    title: plan.title,
    plan,
    stage,
    blocked: plan.status === 'blocked',
    owner: owner && memberRow(owner),
    ...(conflict ? { conflict } : {}),
  };
}

/** Open conflicts by the branch and the plan that did not land. recordMerge keeps at most one per branch. */
function openConflicts(merges: readonly FactoryMerge[]): { byBranch: Map<string, string[]>; byPlan: Map<string, string[]> } {
  const conflicts = merges.filter((merge): merge is FactoryMergeConflict => merge.state === 'conflict');
  return {
    byBranch: new Map(conflicts.map(c => [c.from, c.files])),
    byPlan: new Map(conflicts.filter(c => c.planId).map(c => [c.planId!, c.files])),
  };
}

export function buildFactoryBoard(
  factory: FactoryNode,
  plans: readonly PlanItem[],
  sequences: readonly PlanSequence[],
): FactoryBoard {
  const members = allMembers(factory.members);
  const holdersOf = (planId: string) => members.filter(m => m.planId === planId);
  const planById = new Map(plans.map(plan => [plan.id, plan]));
  const sequenceById = new Map(sequences.map(seq => [seq.id, seq]));
  const asking = askingSessionIds(factory);
  const mergedPlanIds = new Set(factory.merges.filter(m => m.state === 'merged').map(m => m.planId).filter((id): id is string => !!id));
  const conflicts = openConflicts(factory.merges);

  const fill = (sequenceId: string | undefined) => {
    const columns = emptyColumns();
    const queued: BoardCard[] = [];
    const done: BoardCard[] = [];
    const lanePlans = sequenceId ? plans.filter(plan => plan.sequenceId === sequenceId) : [];
    for (const plan of lanePlans) {
      const card = planCard(plan, holdersOf(plan.id), mergedPlanIds.has(plan.id), conflicts.byPlan.get(plan.id));
      const stage = card.stage;
      (stage === 'queued' ? queued : stage === 'done' ? done : columns[stage]).push(card);
    }
    return { columns, queued, done, lanePlans };
  };
  const laneTotal = (lane: Pick<BoardLane, 'columns' | 'queued' | 'done'>) =>
    lane.queued.length + lane.done.length + BOARD_STAGES.reduce((sum, stage) => sum + lane.columns[stage].length, 0);

  // A band is an SM, in tree order. Its sequence fills it once one of its plans
  // names it; an SM with no plan yet still gets its (empty) band. A sequence
  // handed to the factory that no SM runs yet gets a band too, after them.
  const smLanes = members.filter(m => factoryRole(m.roleId).tone === 'sm').map((sm): BoardLane => {
    const subtree = allMembers(sm.children);
    const sequenceId = sm.sequenceId ?? subtree.map(m => m.planId && planById.get(m.planId)?.sequenceId).find((id): id is string => !!id);
    const { columns, queued, done, lanePlans } = fill(sequenceId);
    // Live work with no plan yet is shown, never hidden.
    for (const worker of subtree.filter(m => factoryRole(m.roleId).tone === 'worker' && !m.planId)) {
      columns.inProgress.push({ key: `session:${worker.sessionId}`, title: worker.name, stage: 'inProgress', blocked: false, owner: memberRow(worker) });
    }
    const sequence = sequenceId ? sequenceById.get(sequenceId) : undefined;
    const conflict = sm.branch ? conflicts.byBranch.get(sm.branch) : undefined;
    return {
      id: sm.sessionId,
      title: sequence?.title ?? sm.name,
      sequenceId,
      removable: !!sequenceId && factory.sequenceIds.includes(sequenceId),
      dirPath: lanePlans[0]?.dirPath,
      manager: memberRow(sm),
      asking: asking.has(sm.sessionId),
      ...(conflict ? { conflict } : {}),
      columns,
      queued,
      done,
      total: laneTotal({ columns, queued, done }),
    };
  });
  const running = new Set(smLanes.map(lane => lane.sequenceId).filter((id): id is string => !!id));
  const waitingLanes = factory.sequenceIds.filter(id => !running.has(id)).map((sequenceId): BoardLane => {
    const { columns, queued, done, lanePlans } = fill(sequenceId);
    return {
      id: `seq:${sequenceId}`,
      title: sequenceById.get(sequenceId)?.title ?? sequenceId,
      sequenceId,
      removable: true,
      dirPath: lanePlans[0]?.dirPath ?? sequenceById.get(sequenceId)?.dirPath,
      asking: false,
      columns,
      queued,
      done,
      total: laneTotal({ columns, queued, done }),
    };
  });
  const lanes = [...smLanes, ...waitingLanes];

  const attached = factory.members.filter(m => factoryRole(m.roleId).tone === 'adhoc').map(memberRow);
  const total = lanes.reduce((sum, lane) => sum + lane.total, 0);
  const merged = lanes.reduce((sum, lane) => sum + lane.done.length, 0);
  return {
    lanes,
    attached,
    isEmpty: lanes.length === 0 && attached.length === 0,
    allDone: total > 0 && merged === total,
    hasLanded: factory.merges.some(merge => merge.state === 'merged' && merge.into === factory.targetBranch),
  };
}

/** A merge-log entry as the rail shows it: push state (or the conflict) as a badge. Fixing either is a manager's job, so no action. */
export interface MergeRow {
  key: string;
  from: string;
  into: string;
  at: number;
  /** Empty for a conflict, or a merge that only finished its cleanup. */
  shortSha: string;
  badge: { tone: 'neutral' | 'accent' | 'warn' | 'error'; label: string; title: string };
}

const PUSH_BADGE: Record<FactoryPushState, MergeRow['badge']> = {
  ok: { tone: 'neutral', label: 'pushed', title: 'Pushed to the remote' },
  off: { tone: 'neutral', label: 'push off', title: 'This factory does not push' },
  local: { tone: 'accent', label: 'local', title: 'Not pushed: merged below the target branch' },
  failed: { tone: 'warn', label: 'push failed', title: 'Push failed: the factory manager brings in the remote and retries' },
};

function mergeBadge(merge: FactoryMerge): MergeRow['badge'] {
  if (merge.state === 'conflict') return { tone: 'error', label: 'conflict', title: `Conflicts in ${merge.files.join(', ')}: being resolved, then merged again` };
  const badge = PUSH_BADGE[merge.push];
  return { ...badge, title: merge.error ? `${badge.title}: ${merge.error}` : badge.title };
}

/** The rail's "Recent merges": newest first, at most `limit`. */
export function recentMerges(factory: Pick<FactoryNode, 'merges'> | undefined, limit = 5): MergeRow[] {
  return (factory?.merges ?? []).slice(-limit).reverse().map(merge => ({
    key: `${merge.from}-${merge.at}`,
    from: merge.from,
    into: merge.into,
    at: merge.at,
    shortSha: merge.state === 'merged' ? merge.sha.slice(0, 8) : '',
    badge: mergeBadge(merge),
  }));
}

/** The event log's kind tag: one map, Badge tones (theme tokens), never a colour of its own. */
export const EVENT_TAG: Record<FactoryEventKind, { tone: MergeRow['badge']['tone'] | 'ok'; label: string }> = {
  spawn: { tone: 'accent', label: 'spawn' },
  merge: { tone: 'ok', label: 'merge' },
  conflict: { tone: 'error', label: 'conflict' },
  ask: { tone: 'warn', label: 'ask' },
  settle: { tone: 'neutral', label: 'settled' },
  pause: { tone: 'warn', label: 'pause' },
  resume: { tone: 'ok', label: 'resume' },
  pushRetry: { tone: 'accent', label: 'push' },
  sealBlock: { tone: 'error', label: 'seal' },
  closeRefused: { tone: 'error', label: 'close' },
  trust: { tone: 'neutral', label: 'trust' },
  park: { tone: 'warn', label: 'parked' },
  cancel: { tone: 'error', label: 'cancel' },
};

/** The header's push-failure banner: how many landed merges are not on the remote, and the latest reason. Null when every push went through. */
export function selectPushFailure(factory: Pick<FactoryNode, 'merges'> | undefined): { count: number; error?: string } | null {
  const failed = (factory?.merges ?? []).filter((merge): merge is FactoryMergeLanded => merge.state === 'merged' && merge.push === 'failed');
  if (!failed.length) return null;
  const error = failed.at(-1)!.error;
  return { count: failed.length, ...(error ? { error } : {}) };
}

/**
 * A card's terminal preview stays hidden so the floor reads at a glance. It
 * shows while the pointer is over the card, or while focus is inside it (so the
 * gamepad and keyboard reach it too), and only for a running owner.
 */
export function cardPreviewVisible(card: BoardCard, state: { hovered: boolean; focused: boolean; ownerLive: boolean }): boolean {
  return !!card.owner && state.ownerLive && (state.hovered || state.focused);
}

