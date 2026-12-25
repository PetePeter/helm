/**
 * Pure model for the planner's list view (docs/directory-plans.md → List view).
 *
 * Why a list: the Sugiyama canvas stops being readable past a few dozen plans.
 * The list scales, and dependencies are shown on demand instead of as edges:
 * chips per row, a chain highlight for the selection, and a focus graph of
 * only the selected chain. Sequences stay visible everywhere ("that sequence").
 */
import type { PlanDependency, PlanItem, PlanSequence, PlanStatus } from '../../src/types/plan.js';
import { PLAN_SEQUENCE_COLOR } from '../state-colors.js';

export type PlanListMode = 'outline' | 'status';

/** Status groups in the order the list shows them: active work first, done last. */
export const STATUS_GROUP_ORDER: PlanStatus[] = ['coding', 'review', 'blocked', 'ready', 'planning', 'suggested', 'done'];

export interface SequenceInfo { id: string; title: string; missionStatement: string; color: string }

export interface PlanGraph {
  byId: Map<string, PlanItem>;
  /** id → blocker ids, in dependency insertion order. */
  after: Map<string, string[]>;
  /** id → ids it blocks. */
  before: Map<string, string[]>;
  sequences: Map<string, SequenceInfo>;
}

export function buildPlanGraph(items: PlanItem[], deps: PlanDependency[], sequences: PlanSequence[]): PlanGraph {
  const byId = new Map(items.map(item => [item.id, item]));
  const after = new Map<string, string[]>(items.map(item => [item.id, []]));
  const before = new Map<string, string[]>(items.map(item => [item.id, []]));
  for (const dep of deps) {
    if (!byId.has(dep.fromId) || !byId.has(dep.toId)) continue;
    after.get(dep.toId)!.push(dep.fromId);
    before.get(dep.fromId)!.push(dep.toId);
  }
  const ordered = [...sequences].sort((a, b) => a.order - b.order);
  const seqs = new Map(ordered.map((seq) => [seq.id, {
    id: seq.id, title: seq.title, missionStatement: seq.missionStatement, color: PLAN_SEQUENCE_COLOR,
  }]));
  return { byId, after, before, sequences: seqs };
}

/** Plans passing the planner filters: the filtered layout holds exactly those. */
export function visibleIdsOf(layout: { nodes: ReadonlyArray<{ id: string }> }): Set<string> {
  return new Set(layout.nodes.map(node => node.id));
}

/** The sequence a plan belongs to, or null (also for a dangling sequenceId). */
export function sequenceOf(graph: PlanGraph, id: string): SequenceInfo | null {
  const seqId = graph.byId.get(id)?.sequenceId;
  return seqId ? graph.sequences.get(seqId) ?? null : null;
}

function walk(start: string, next: Map<string, string[]>): Set<string> {
  const seen = new Set<string>();
  const stack = [...(next.get(start) ?? [])];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(next.get(id) ?? []));
  }
  return seen;
}

/** Everything the plan waits on (transitively) and everything waiting on it. */
export function chainOf(graph: PlanGraph, id: string): { up: Set<string>; down: Set<string> } {
  return { up: walk(id, graph.after), down: walk(id, graph.before) };
}

export interface StatusGroup { status: PlanStatus; items: PlanItem[] }

export function statusGroups(items: PlanItem[]): StatusGroup[] {
  return STATUS_GROUP_ORDER
    .map(status => ({ status, items: items.filter(item => item.status === status) }))
    .filter(group => group.items.length > 0);
}

export type OutlineRow =
  | { kind: 'sequence'; key: string; sequence: SequenceInfo | null; done: number; total: number; folded: boolean; holdsSelection: boolean }
  | { kind: 'plan'; key: string; item: PlanItem; depth: number; foldable: boolean; folded: boolean;
      hidden: number; hiddenOpen: number; holdsSelection: boolean; alsoAfter: string[] };

/** Fold key for a sequence box; `null` sequence = plans in no sequence. */
export const sequenceFoldKey = (sequenceId: string | null): string => `seq:${sequenceId ?? ''}`;

/** Plans per sequence box (`null` = in no sequence), in the order given. */
function bySequenceBox(graph: PlanGraph, items: Iterable<PlanItem>): Map<string | null, PlanItem[]> {
  const boxes = new Map<string | null, PlanItem[]>();
  for (const item of items) {
    const seqId = sequenceOf(graph, item.id)?.id ?? null;
    const box = boxes.get(seqId);
    if (box) box.push(item); else boxes.set(seqId, [item]);
  }
  return boxes;
}

/**
 * Sequence boxes (display order, then "no sequence"), each holding a
 * dependency tree of its members. A plan nests under its first blocker inside
 * the same sequence; further in-sequence blockers become `alsoAfter`.
 * Blockers in other sequences show on the row's chips instead.
 *
 * Runs on every plan change while the list is open, so everything a row needs
 * is looked up in maps built once: the cost grows with the number of plans.
 */
export function buildOutline(
  graph: PlanGraph,
  visible: PlanItem[],
  folded: ReadonlySet<string>,
  selectedId: string | null,
): OutlineRow[] {
  const rows: OutlineRow[] = [];
  const chain = selectedId && graph.byId.has(selectedId)
    ? (() => { const c = chainOf(graph, selectedId); return new Set([selectedId, ...c.up, ...c.down]); })()
    : new Set<string>();
  const boxes: Array<SequenceInfo | null> = [...graph.sequences.values(), null];
  const visibleByBox = bySequenceBox(graph, visible);
  const allByBox = bySequenceBox(graph, graph.byId.values());
  for (const seq of boxes) {
    const seqId = seq?.id ?? null;
    const members = visibleByBox.get(seqId);
    if (!members) continue;
    const all = allByBox.get(seqId) ?? [];
    const boxKey = sequenceFoldKey(seqId);
    const boxFolded = folded.has(boxKey);
    rows.push({
      kind: 'sequence', key: boxKey, sequence: seq, done: all.filter(i => i.status === 'done').length, total: all.length,
      folded: boxFolded, holdsSelection: boxFolded && members.some(m => chain.has(m.id)),
    });
    if (boxFolded) continue;
    const inBox = new Set(members.map(m => m.id));
    const innerAfter = new Map(members.map(m => [m.id, (graph.after.get(m.id) ?? []).filter(a => inBox.has(a))]));
    const childrenOf = new Map<string, PlanItem[]>(members.map(m => [m.id, []]));
    const roots: PlanItem[] = [];
    for (const member of members) {
      const parent = innerAfter.get(member.id)![0];
      (parent === undefined ? roots : childrenOf.get(parent)!).push(member);
    }
    const descendants = (id: string, acc: string[] = []): string[] => {
      for (const child of childrenOf.get(id)!) { acc.push(child.id); descendants(child.id, acc); }
      return acc;
    };
    const emit = (item: PlanItem, depth: number) => {
      const kids = childrenOf.get(item.id)!;
      const isFolded = kids.length > 0 && folded.has(item.id);
      const hidden = isFolded ? descendants(item.id) : [];
      rows.push({
        kind: 'plan', key: item.id, item, depth, foldable: kids.length > 0, folded: isFolded,
        hidden: hidden.length, hiddenOpen: hidden.filter(id => graph.byId.get(id)?.status !== 'done').length,
        holdsSelection: hidden.some(id => chain.has(id)), alsoAfter: innerAfter.get(item.id)!.slice(1),
      });
      if (!isFolded) for (const kid of kids) emit(kid, depth + 1);
    };
    for (const root of roots) emit(root, 0);
  }
  return rows;
}

/** A blocker shown on a plan's row. `crossSequence` names the blocker's sequence when it is another one (Outline). */
export interface BlockerChip {
  id: string; label: string; title: string; done: boolean; crossSequence: { title: string; color: string } | null;
}

/** Everything one plan row draws except its live team names, so equal rows look the same. */
export interface PlanRow {
  item: PlanItem;
  rowClass: Record<string, boolean>;
  selected: boolean;
  sequence: SequenceInfo | null;
  chips: BlockerChip[];
  /** How many plans wait on this one. */
  unblocks: number;
  /** Tree position in the Outline; null in Status mode, which shows the sequence as a pill instead. */
  outline: {
    depth: number; foldable: boolean; folded: boolean; hidden: number; hiddenOpen: number; holdsSelection: boolean;
    /** Further blockers in the same sequence, as labels. */
    alsoAfter: string;
  } | null;
}

export function buildPlanRow(
  graph: PlanGraph,
  row: { item: PlanItem } | Extract<OutlineRow, { kind: 'plan' }>,
  look: { rowClass: Record<string, boolean>; selected: boolean },
): PlanRow {
  const { item } = row;
  const sequence = sequenceOf(graph, item.id);
  const outline = 'depth' in row ? row : null;
  return {
    item, ...look, sequence,
    chips: (graph.after.get(item.id) ?? []).map((id) => {
      const blocker = graph.byId.get(id)!;
      const theirs = sequenceOf(graph, id);
      return {
        id, label: blocker.humanId ?? id.slice(0, 6), title: blocker.title, done: blocker.status === 'done',
        crossSequence: outline && theirs?.id !== sequence?.id
          ? { title: theirs?.title ?? 'no sequence', color: theirs?.color ?? 'var(--text-secondary)' }
          : null,
      };
    }),
    unblocks: graph.before.get(item.id)?.length ?? 0,
    outline: outline && {
      depth: outline.depth, foldable: outline.foldable, folded: outline.folded, hidden: outline.hidden,
      hiddenOpen: outline.hiddenOpen, holdsSelection: outline.holdsSelection,
      alsoAfter: outline.alsoAfter.map((id) => graph.byId.get(id)?.humanId ?? '').join(', '),
    },
  };
}

/** Every fold key that can fold: sequence boxes and plans with children. */
export function allFoldKeys(rows: OutlineRow[]): string[] {
  return rows.filter(row => row.kind === 'sequence' || row.foldable).map(row => row.key);
}

export interface FocusNode { id: string; x: number; y: number }
export interface FocusLane { sequence: SequenceInfo | null; y: number; height: number }
export interface FocusLayout { nodes: FocusNode[]; edges: Array<{ fromId: string; toId: string }>; lanes: FocusLane[]; width: number; height: number }

export const FOCUS_NODE_W = 170;
export const FOCUS_NODE_H = 46;
const GAP_X = 40;
const GAP_Y = 12;
const LANE_PAD = 26;

/**
 * Left-to-right layered layout of a small id set (one plan's chain or one
 * sequence), rows grouped into one lane per sequence so a chain crossing
 * sequences is visible at a glance.
 */
export function layoutFocus(graph: PlanGraph, ids: Set<string>): FocusLayout {
  const level = new Map<string, number>();
  const visiting = new Set<string>();
  const levelOf = (id: string): number => {
    const known = level.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0; // defensive: plans are a DAG
    visiting.add(id);
    const parents = (graph.after.get(id) ?? []).filter(a => ids.has(a));
    const value = parents.length ? Math.max(...parents.map(levelOf)) + 1 : 0;
    visiting.delete(id);
    level.set(id, value);
    return value;
  };
  ids.forEach(levelOf);
  const seqOrder = [...graph.sequences.keys()];
  const laneOf = (id: string) => {
    const seq = sequenceOf(graph, id);
    return seq ? seqOrder.indexOf(seq.id) : seqOrder.length;
  };
  const laneIds = [...new Set([...ids].map(laneOf))].sort((a, b) => a - b);
  const columns = Math.max(0, ...level.values()) + 1;
  const laneRows = new Map(laneIds.map(lane => {
    let rowsNeeded = 1;
    for (let col = 0; col < columns; col++) {
      rowsNeeded = Math.max(rowsNeeded, [...ids].filter(id => laneOf(id) === lane && level.get(id) === col).length);
    }
    return [lane, rowsNeeded];
  }));
  const lanes: FocusLane[] = [];
  const laneY = new Map<number, number>();
  let y = 0;
  for (const lane of laneIds) {
    const height = LANE_PAD + laneRows.get(lane)! * (FOCUS_NODE_H + GAP_Y);
    laneY.set(lane, y + LANE_PAD);
    lanes.push({ sequence: lane < seqOrder.length ? graph.sequences.get(seqOrder[lane])! : null, y, height });
    y += height + GAP_Y;
  }
  const used = new Map<string, number>();
  const nodes: FocusNode[] = [...ids].sort().map(id => {
    const lane = laneOf(id);
    const col = level.get(id)!;
    const slot = `${lane}:${col}`;
    const row = used.get(slot) ?? 0;
    used.set(slot, row + 1);
    return { id, x: 8 + col * (FOCUS_NODE_W + GAP_X), y: laneY.get(lane)! + row * (FOCUS_NODE_H + GAP_Y) };
  });
  const edges = [...ids].flatMap(id => (graph.after.get(id) ?? []).filter(a => ids.has(a)).map(fromId => ({ fromId, toId: id })));
  return { nodes, edges, lanes, width: 16 + columns * (FOCUS_NODE_W + GAP_X) - GAP_X, height: Math.max(0, y - GAP_Y) };
}
