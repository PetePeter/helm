/**
 * Planner view state for the list view: which view (list or canvas), list
 * mode, graph pane, chain highlight and folds — persisted per directory so a
 * folder reopens the way it was left. Navigation for the d-pad / arrow keys
 * lives here too, so the gamepad and keyboard walk the same row order the
 * list renders. Takes the planner data as an argument (no plan-screen import).
 */
import { reactive } from 'vue';
import type { PlanDependency, PlanItem, PlanSequence } from '../../src/types/plan.js';
import {
  allFoldKeys, buildOutline, buildPlanGraph, statusGroups, type OutlineRow, type PlanGraph, type PlanListMode,
} from './plan-list-model.js';

/** 'archive' is the read-only Archive view; it reopens as 'list'. */
export type PlanView = 'list' | 'canvas' | 'archive';

export const statusFoldKey = (status: string): string => `status:${status}`;

interface PersistedListView { view: PlanView; mode: PlanListMode; graph: boolean; lens: boolean; folded: string[] }

const DEFAULTS: PersistedListView = { view: 'list', mode: 'outline', graph: true, lens: true, folded: [statusFoldKey('done')] };

export const planListState = reactive({
  dirPath: '',
  view: DEFAULTS.view as PlanView,
  mode: DEFAULTS.mode as PlanListMode,
  graph: DEFAULTS.graph,
  lens: DEFAULTS.lens,
  folded: new Set<string>(DEFAULTS.folded),
  /** A selected sequence header (whole-sequence focus); session-only. */
  selectedSequenceId: null as string | null,
});

const storageKey = (dirPath: string) => `plan-list-v1:${btoa(unescape(encodeURIComponent(dirPath)))}`;

export function loadPlanListView(dirPath: string): void {
  if (planListState.dirPath === dirPath) return;
  let saved: Partial<PersistedListView> = {};
  try { saved = JSON.parse(localStorage.getItem(storageKey(dirPath)) ?? '{}') ?? {}; } catch { /* corrupt → defaults */ }
  planListState.dirPath = dirPath;
  planListState.view = saved.view === 'canvas' ? 'canvas' : 'list';
  planListState.mode = saved.mode === 'status' ? 'status' : 'outline';
  planListState.graph = saved.graph ?? DEFAULTS.graph;
  planListState.lens = saved.lens ?? DEFAULTS.lens;
  planListState.folded = new Set(Array.isArray(saved.folded) ? saved.folded.filter(k => typeof k === 'string') : DEFAULTS.folded);
  planListState.selectedSequenceId = null;
}

export function savePlanListView(): void {
  if (!planListState.dirPath) return;
  const data: PersistedListView = {
    view: planListState.view, mode: planListState.mode, graph: planListState.graph, lens: planListState.lens,
    folded: [...planListState.folded],
  };
  try { localStorage.setItem(storageKey(planListState.dirPath), JSON.stringify(data)); } catch { /* quota — ignore */ }
}

export function setPlanListOption<K extends 'view' | 'mode' | 'graph' | 'lens'>(key: K, value: (typeof planListState)[K]): void {
  planListState[key] = value;
  savePlanListView();
}

export function toggleFold(key: string, fold?: boolean): void {
  const next = fold ?? !planListState.folded.has(key);
  if (next) planListState.folded.add(key); else planListState.folded.delete(key);
  savePlanListView();
}

/** The planner data the list needs. `visibleIds` = plans passing the filters. */
export interface PlanListSource {
  items: PlanItem[];
  deps: PlanDependency[];
  sequences: PlanSequence[];
  visibleIds: ReadonlySet<string>;
  selectedId: string | null;
}

export type StatusRow =
  | { kind: 'group'; key: string; status: PlanItem['status']; count: number; folded: boolean }
  | { kind: 'plan'; key: string; item: PlanItem };

/** Pass the caller's graph when it already has one; it is the costliest part. */
export function listRows(src: PlanListSource, graph: PlanGraph = buildPlanGraph(src.items, src.deps, src.sequences)): { outline: OutlineRow[]; status: StatusRow[] } {
  const visible = src.items.filter(item => src.visibleIds.has(item.id));
  const outline = planListState.mode === 'outline' ? buildOutline(graph, visible, planListState.folded, src.selectedId) : [];
  const status: StatusRow[] = [];
  if (planListState.mode === 'status') {
    for (const group of statusGroups(visible)) {
      const key = statusFoldKey(group.status);
      const folded = planListState.folded.has(key);
      status.push({ kind: 'group', key, status: group.status, count: group.items.length, folded });
      if (!folded) for (const item of group.items) status.push({ kind: 'plan', key: item.id, item });
    }
  }
  return { outline, status };
}

export function foldAll(src: PlanListSource, graph?: PlanGraph): void {
  // Expand first so nested foldable rows are discoverable, then fold them all.
  planListState.folded.clear();
  for (const key of allFoldKeys(listRows(src, graph).outline)) planListState.folded.add(key);
  savePlanListView();
}

export function expandAll(): void {
  planListState.folded.clear();
  savePlanListView();
}

/**
 * D-pad / arrow keys in the list. Up/down step through plan rows in render
 * order; right unfolds and left folds the selected plan's branch (outline).
 * Returns the plan id to select, or null when nothing changes.
 */
export function navigatePlanList(src: PlanListSource, dir: 'up' | 'down' | 'left' | 'right', graph?: PlanGraph): string | null {
  const rows = listRows(src, graph);
  const planIds = planListState.mode === 'outline'
    ? rows.outline.filter(r => r.kind === 'plan').map(r => r.key)
    : rows.status.filter(r => r.kind === 'plan').map(r => r.key);
  if (planIds.length === 0) return null;
  const at = src.selectedId ? planIds.indexOf(src.selectedId) : -1;
  if (dir === 'up' || dir === 'down') {
    if (at < 0) return planIds[0];
    const next = planIds[Math.max(0, Math.min(planIds.length - 1, at + (dir === 'down' ? 1 : -1)))];
    return next === src.selectedId ? null : next;
  }
  if (planListState.mode === 'outline' && src.selectedId) {
    const row = rows.outline.find(r => r.kind === 'plan' && r.key === src.selectedId);
    if (row?.kind === 'plan' && row.foldable) toggleFold(row.key, dir === 'left');
  }
  return null;
}
