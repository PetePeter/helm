<script setup lang="ts">
/**
 * Planner list view (docs/directory-plans.md → List view): Outline or Status
 * rows, sequence identity on every row, a chain highlight for the selection
 * and an optional focus graph of just that chain or sequence.
 * The canvas stays available; this view is the default for large folders.
 */
import { computed, nextTick, ref, watch } from 'vue';
import type { PlanDependency, PlanItem, PlanSequence } from '../../../src/types/plan.js';
import { getDisplayTitle } from '../../types.js';
import { getPlanStatusColor } from '../../state-colors.js';
import {
  buildPlanGraph, chainOf, layoutFocus, sequenceOf, sequenceFoldKey, FOCUS_NODE_W, FOCUS_NODE_H, type SequenceInfo,
} from '../../plans/plan-list-model.js';
import {
  expandAll, foldAll, listRows, navigatePlanList, planListState, setPlanListOption, toggleFold, type PlanListSource,
} from '../../plans/plan-list-state.js';

const props = defineProps<{
  items: PlanItem[];
  deps: PlanDependency[];
  sequences: PlanSequence[];
  visibleIds: ReadonlySet<string>;
  selectedId: string | null;
}>();

const emit = defineEmits<{ nodeClick: [id: string]; editNode: [id: string] }>();

const STATUS_LABEL: Record<string, string> = {
  planning: 'Planning', ready: 'Ready', coding: 'Coding', review: 'Review', blocked: 'Blocked', done: 'Done', suggested: 'Suggested',
};

const source = computed<PlanListSource>(() => ({
  items: props.items, deps: props.deps, sequences: props.sequences, visibleIds: props.visibleIds, selectedId: props.selectedId,
}));
const graph = computed(() => buildPlanGraph(props.items, props.deps, props.sequences));
const rows = computed(() => listRows(source.value));

const selectedSequence = computed<SequenceInfo | null>(() =>
  planListState.selectedSequenceId ? graph.value.sequences.get(planListState.selectedSequenceId) ?? null : null);

/** Ids the highlight / focus graph cover: the selected sequence, else the selected plan's chain. */
const focusIds = computed<Set<string> | null>(() => {
  if (selectedSequence.value) {
    return new Set(props.items.filter(i => i.sequenceId === selectedSequence.value!.id).map(i => i.id));
  }
  if (!props.selectedId || !graph.value.byId.has(props.selectedId)) return null;
  const { up, down } = chainOf(graph.value, props.selectedId);
  return new Set([props.selectedId, ...up, ...down]);
});
const chain = computed(() => props.selectedId && graph.value.byId.has(props.selectedId) ? chainOf(graph.value, props.selectedId) : null);

function rowClass(id: string): Record<string, boolean> {
  const item = graph.value.byId.get(id);
  const seqSel = selectedSequence.value;
  const inFocus = focusIds.value?.has(id) ?? true;
  return {
    'pl-row--done': item?.status === 'done',
    'pl-row--selected': seqSel ? item?.sequenceId === seqSel.id : id === props.selectedId,
    'pl-row--up': !seqSel && !!chain.value?.up.has(id),
    'pl-row--down': !seqSel && !!chain.value?.down.has(id),
    'pl-row--faded': planListState.lens && !!focusIds.value && !inFocus,
  };
}

function blockerChips(item: PlanItem) {
  const mine = sequenceOf(graph.value, item.id);
  return (graph.value.after.get(item.id) ?? []).map((id) => {
    const blocker = graph.value.byId.get(id)!;
    const theirs = sequenceOf(graph.value, id);
    return {
      id, label: blocker.humanId ?? id.slice(0, 6), title: blocker.title, done: blocker.status === 'done',
      // Name the other sequence when the dependency leaves this one.
      crossSequence: theirs?.id !== mine?.id ? (theirs ?? { title: 'no sequence', color: 'var(--text-secondary)' }) : null,
    };
  });
}
const unblocksCount = (id: string) => graph.value.before.get(id)?.length ?? 0;
const seqOf = (id: string) => sequenceOf(graph.value, id);
const labelOf = (id: string) => graph.value.byId.get(id)?.humanId ?? '';

function selectPlan(id: string): void {
  planListState.selectedSequenceId = null;
  emit('nodeClick', id);
}
function selectSequence(id: string | undefined): void {
  if (!id) return;
  planListState.selectedSequenceId = planListState.selectedSequenceId === id ? null : id;
}

const focus = computed(() => focusIds.value && planListState.graph ? layoutFocus(graph.value, focusIds.value) : null);
const focusPos = computed(() => new Map(focus.value?.nodes.map(n => [n.id, n]) ?? []));
function edgePath(fromId: string, toId: string): string {
  const a = focusPos.value.get(fromId)!; const b = focusPos.value.get(toId)!;
  const x1 = a.x + FOCUS_NODE_W, y1 = a.y + FOCUS_NODE_H / 2, x2 = b.x - 4, y2 = b.y + FOCUS_NODE_H / 2;
  return `M${x1},${y1} C${x1 + 22},${y1} ${x2 - 22},${y2} ${x2},${y2}`;
}
const shortTitle = (id: string) => {
  const t = graph.value.byId.get(id)?.title ?? '';
  return t.length > 24 ? `${t.slice(0, 23)}…` : t;
};
const ARROWS: Record<string, 'up' | 'down' | 'left' | 'right'> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
/** Arrow keys walk the same row order as the d-pad; Enter edits. Other keys bubble (Delete → planner). */
function onKeydown(event: KeyboardEvent): void {
  const dir = ARROWS[event.key];
  if (dir) {
    event.preventDefault();
    const next = navigatePlanList(source.value, dir);
    if (next) selectPlan(next);
  } else if (event.key === 'Enter' && props.selectedId) {
    event.preventDefault();
    emit('editNode', props.selectedId);
  }
}

// Keep the selected row on screen while stepping through a long list.
watch(() => props.selectedId, async (id) => {
  if (!id) return;
  await nextTick();
  listRef.value?.querySelector(`[data-plan-id="${CSS.escape(id)}"]`)?.scrollIntoView?.({ block: 'nearest' });
});
const listRef = ref<HTMLElement | null>(null);

const focusedPlan = computed(() => props.selectedId ? graph.value.byId.get(props.selectedId) ?? null : null);
</script>

<template>
  <div class="pl" tabindex="0" @keydown="onKeydown">
    <div class="pl-bar">
      <div class="pl-seg" role="group" aria-label="List mode">
        <button class="focusable" :class="{ on: planListState.mode === 'outline' }" @click="setPlanListOption('mode', 'outline')">Outline</button>
        <button class="focusable" :class="{ on: planListState.mode === 'status' }" @click="setPlanListOption('mode', 'status')">Status</button>
      </div>
      <template v-if="planListState.mode === 'outline'">
        <button class="pl-chip focusable" @click="foldAll(source)">Fold all</button>
        <button class="pl-chip focusable" @click="expandAll()">Expand all</button>
      </template>
      <span class="pl-spacer"></span>
      <button class="pl-chip focusable" :class="{ on: planListState.lens }" title="Highlight the selected plan's chain and fade the rest" @click="setPlanListOption('lens', !planListState.lens)">Chain highlight</button>
      <button class="pl-chip focusable" :class="{ on: planListState.graph }" @click="setPlanListOption('graph', !planListState.graph)">Graph pane</button>
      <span class="pl-legend"><i class="pl-legend__up"></i>upstream <i class="pl-legend__down"></i>downstream</span>
    </div>

    <div class="pl-body">
      <div ref="listRef" class="pl-list" role="tree">
        <!-- Outline: sequence boxes holding dependency trees -->
        <template v-if="planListState.mode === 'outline'">
          <template v-for="row in rows.outline" :key="row.key">
            <div
              v-if="row.kind === 'sequence'"
              class="pl-seq"
              :class="{ 'pl-seq--selected': !!row.sequence && planListState.selectedSequenceId === row.sequence.id }"
              :style="{ borderLeftColor: row.sequence?.color ?? 'var(--text-dim)' }"
              @click="selectSequence(row.sequence?.id)"
            >
              <button class="pl-fold" :aria-label="row.folded ? 'Unfold' : 'Fold'" @click.stop="toggleFold(row.key)">{{ row.folded ? '▸' : '▾' }}</button>
              <span class="pl-seq__title" :style="{ color: row.sequence?.color ?? 'var(--text-secondary)' }">{{ row.sequence?.title ?? 'No sequence' }}</span>
              <span class="pl-seq__mission">{{ row.sequence?.missionStatement ?? '' }}</span>
              <span v-if="row.holdsSelection" class="pl-inside">◆ selection inside</span>
              <span class="pl-count">{{ row.done }}/{{ row.total }} done</span>
              <span class="pl-prog"><i :style="{ width: `${row.total ? (row.done / row.total) * 100 : 0}%`, background: row.sequence?.color ?? 'var(--text-dim)' }"></i></span>
            </div>
            <div
              v-else
              class="pl-row"
              :class="rowClass(row.item.id)"
              :style="{ paddingLeft: `calc(var(--spacing-sm) + ${row.depth * 20}px)` }"
              role="treeitem"
              :aria-selected="row.item.id === selectedId"
              :aria-expanded="row.foldable ? !row.folded : undefined"
              :data-plan-id="row.item.id"
              @click="selectPlan(row.item.id)"
              @dblclick="emit('editNode', row.item.id)"
            >
              <span v-if="seqOf(row.item.id)" class="pl-row__seqbar" :style="{ background: seqOf(row.item.id)!.color }"></span>
              <button v-if="row.foldable" class="pl-fold" :aria-label="row.folded ? 'Unfold' : 'Fold'" @click.stop="toggleFold(row.key)">{{ row.folded ? '▸' : '▾' }}</button>
              <span v-else class="pl-fold pl-fold--blank"></span>
              <span class="pl-dot" :style="{ background: getPlanStatusColor(row.item.status) }"></span>
              <span class="pl-id">{{ row.item.humanId }}</span>
              <span class="pl-title">{{ getDisplayTitle(row.item.title, row.item.type) }}</span>
              <span v-if="row.item.status === 'blocked' && row.item.stateInfo" class="pl-why">— {{ row.item.stateInfo }}</span>
              <span v-if="row.alsoAfter.length" class="pl-also">also after {{ row.alsoAfter.map(labelOf).join(', ') }}</span>
              <span v-if="row.folded" class="pl-count">{{ row.hidden }} hidden · {{ row.hiddenOpen }} open<span v-if="row.holdsSelection" class="pl-inside"> ◆ selection inside</span></span>
              <span v-for="chip in blockerChips(row.item)" :key="chip.id" class="pl-dep" :class="chip.done ? 'pl-dep--done' : 'pl-dep--open'" :title="`Waits on ${chip.title}`">
                ⟵ {{ chip.label }}<template v-if="chip.crossSequence"> · <span :style="{ color: chip.crossSequence.color }">{{ chip.crossSequence.title }}</span></template>
              </span>
              <span v-if="unblocksCount(row.item.id)" class="pl-dep" title="Plans this unblocks">→ {{ unblocksCount(row.item.id) }}</span>
            </div>
          </template>
        </template>

        <!-- Status: groups by lifecycle state, sequence pill on each row -->
        <template v-else>
          <template v-for="row in rows.status" :key="row.key">
            <div v-if="row.kind === 'group'" class="pl-group" @click="toggleFold(row.key)">
              {{ row.folded ? '▸' : '▾' }} {{ STATUS_LABEL[row.status] ?? row.status }} · {{ row.count }}
            </div>
            <div
              v-else
              class="pl-row"
              :class="rowClass(row.item.id)"
              role="treeitem"
              :aria-selected="row.item.id === selectedId"
              :data-plan-id="row.item.id"
              @click="selectPlan(row.item.id)"
              @dblclick="emit('editNode', row.item.id)"
            >
              <span v-if="seqOf(row.item.id)" class="pl-row__seqbar" :style="{ background: seqOf(row.item.id)!.color }"></span>
              <span class="pl-dot" :style="{ background: getPlanStatusColor(row.item.status) }"></span>
              <span class="pl-id">{{ row.item.humanId }}</span>
              <span class="pl-title">{{ getDisplayTitle(row.item.title, row.item.type) }}</span>
              <span v-if="row.item.status === 'blocked' && row.item.stateInfo" class="pl-why">— {{ row.item.stateInfo }}</span>
              <span v-if="seqOf(row.item.id)" class="pl-pill" :style="{ color: seqOf(row.item.id)!.color, borderColor: seqOf(row.item.id)!.color }">{{ seqOf(row.item.id)!.title }}</span>
              <span v-for="chip in blockerChips(row.item)" :key="chip.id" class="pl-dep" :class="chip.done ? 'pl-dep--done' : 'pl-dep--open'" :title="`Waits on ${chip.title}`">⟵ {{ chip.label }}</span>
              <span v-if="unblocksCount(row.item.id)" class="pl-dep" title="Plans this unblocks">→ {{ unblocksCount(row.item.id) }}</span>
            </div>
          </template>
        </template>
        <p v-if="visibleIds.size === 0" class="pl-empty">No plans match the filters.</p>
      </div>

      <aside v-if="planListState.graph" class="pl-graph" aria-label="Focus graph">
        <template v-if="focus">
          <h3 v-if="selectedSequence" class="pl-graph__title" :style="{ color: selectedSequence.color }">{{ selectedSequence.title }}</h3>
          <h3 v-else class="pl-graph__title">{{ focusedPlan?.humanId }} chain</h3>
          <p class="pl-graph__hint">{{ focusIds!.size }} of {{ items.length }} plans · click a node to refocus</p>
          <svg :width="focus.width" :height="focus.height" class="pl-graph__svg">
            <defs>
              <marker id="pl-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8z" fill="var(--text-dim)" /></marker>
            </defs>
            <g v-for="lane in focus.lanes" :key="lane.sequence?.id ?? 'none'">
              <rect x="2" :y="lane.y" :width="focus.width - 4" :height="lane.height" rx="6" class="pl-lane" :style="{ stroke: lane.sequence?.color ?? 'var(--text-dim)' }" />
              <text x="10" :y="lane.y + 16" class="pl-lane__label" :style="{ fill: lane.sequence?.color ?? 'var(--text-secondary)' }">{{ lane.sequence?.title ?? 'No sequence' }}</text>
            </g>
            <path v-for="edge in focus.edges" :key="`${edge.fromId}>${edge.toId}`" :d="edgePath(edge.fromId, edge.toId)" class="pl-edge" marker-end="url(#pl-arrow)" />
            <g v-for="node in focus.nodes" :key="node.id" class="pl-node" @click="selectPlan(node.id)" @dblclick="emit('editNode', node.id)">
              <rect :x="node.x" :y="node.y" :width="FOCUS_NODE_W" :height="FOCUS_NODE_H" rx="6"
                :class="{ 'pl-node--selected': node.id === selectedId, 'pl-node--done': graph.byId.get(node.id)?.status === 'done' }"
                :style="{ stroke: getPlanStatusColor(graph.byId.get(node.id)?.status ?? 'planning') }" />
              <circle :cx="node.x + 12" :cy="node.y + 14" r="4.5" :fill="getPlanStatusColor(graph.byId.get(node.id)?.status ?? 'planning')" />
              <text :x="node.x + 22" :y="node.y + 18" class="pl-node__meta">{{ labelOf(node.id) }} · {{ STATUS_LABEL[graph.byId.get(node.id)?.status ?? ''] }}</text>
              <text :x="node.x + 10" :y="node.y + 35" class="pl-node__title">{{ shortTitle(node.id) }}</text>
            </g>
          </svg>
          <div v-if="focusedPlan && !selectedSequence" class="pl-graph__detail">
            <strong>{{ focusedPlan.title }}</strong>
            <span v-if="seqOf(focusedPlan.id)" class="pl-pill" :style="{ color: seqOf(focusedPlan.id)!.color, borderColor: seqOf(focusedPlan.id)!.color }">{{ seqOf(focusedPlan.id)!.title }}</span>
            <p>Waits on: {{ (graph.after.get(focusedPlan.id) ?? []).map(labelOf).join(', ') || 'nothing' }} · Unblocks: {{ (graph.before.get(focusedPlan.id) ?? []).map(labelOf).join(', ') || 'nothing' }}</p>
          </div>
          <p v-else-if="selectedSequence" class="pl-graph__hint">{{ selectedSequence.missionStatement }}</p>
        </template>
        <p v-else class="pl-graph__hint">Select a plan or a sequence header to see its chain.</p>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.pl:focus { outline: none; }
.pl { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.pl-bar { display: flex; align-items: center; gap: var(--spacing-xs); padding: var(--spacing-xs) var(--spacing-sm); border-bottom: 1px solid var(--border); flex-wrap: wrap; }
.pl-seg { display: flex; border: 1px solid var(--border); border-radius: var(--radius-sm); overflow: hidden; }
.pl-seg button { background: var(--bg-tertiary); color: var(--text-secondary); border: 0; padding: 3px 10px; cursor: pointer; font-size: var(--font-size-sm); }
.pl-seg button.on { background: var(--accent-tint); color: var(--accent); }
.pl-chip { padding: 2px 8px; border: 1px solid var(--border); border-radius: 10px; background: none; color: var(--text-secondary); font-size: var(--font-size-sm); cursor: pointer; }
.pl-chip.on { border-color: var(--accent); color: var(--accent); }
.pl-spacer { flex: 1; }
.pl-legend { font-size: 11px; color: var(--text-secondary); display: flex; align-items: center; gap: 4px; }
.pl-legend i { display: inline-block; width: 10px; height: 3px; margin-left: 6px; }
.pl-legend__up { background: var(--status-ready); }
.pl-legend__down { background: var(--warning); }
.pl-body { display: flex; flex: 1; min-height: 0; }
.pl-list { flex: 1; overflow: auto; min-width: 0; }
.pl-graph { width: 42%; max-width: 640px; border-left: 1px solid var(--border); overflow: auto; padding: var(--spacing-sm); }
.pl-seq { display: flex; align-items: center; gap: var(--spacing-sm); padding: 6px var(--spacing-sm); background: var(--bg-secondary); border-bottom: 1px solid var(--border); border-left: 3px solid; cursor: pointer; position: sticky; top: 0; z-index: 1; }
.pl-seq--selected { background: var(--accent-tint); }
.pl-seq__title { font-weight: 600; white-space: nowrap; }
.pl-seq__mission { flex: 1; color: var(--text-secondary); font-size: var(--font-size-sm); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pl-group { padding: 5px var(--spacing-sm); font-size: 11px; letter-spacing: .06em; text-transform: uppercase; color: var(--text-secondary); background: var(--bg-secondary); border-bottom: 1px solid var(--border); cursor: pointer; position: sticky; top: 0; z-index: 1; }
.pl-row { position: relative; display: flex; align-items: center; gap: var(--spacing-sm); padding: 5px var(--spacing-sm); border-bottom: 1px solid var(--border); cursor: pointer; font-size: var(--font-size-sm); }
.pl-row:hover { background: var(--bg-hover); }
.pl-row--selected { background: var(--accent-tint); box-shadow: var(--focus-ring); }
.pl-row--up { box-shadow: inset 3px 0 0 var(--status-ready); }
.pl-row--down { box-shadow: inset 3px 0 0 var(--warning); }
.pl-row--faded { opacity: .35; }
.pl-row--done .pl-title { text-decoration: line-through; color: var(--text-dim); }
.pl-row__seqbar { position: absolute; left: 0; top: 0; bottom: 0; width: 3px; }
.pl-fold { width: 16px; flex: none; background: none; border: 0; color: var(--text-secondary); cursor: pointer; padding: 0; }
.pl-fold:hover { color: var(--accent); }
.pl-dot { width: 9px; height: 9px; border-radius: 50%; flex: none; }
.pl-id { color: var(--text-secondary); font-family: var(--font-mono); font-size: 12px; width: 56px; flex: none; }
.pl-title { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pl-why { color: var(--warning); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 30%; }
.pl-also, .pl-count { font-size: 11px; color: var(--text-secondary); flex: none; }
.pl-inside { color: var(--accent); font-size: 11px; flex: none; }
.pl-prog { width: 70px; height: 5px; background: var(--bg-tertiary); border-radius: 3px; overflow: hidden; flex: none; }
.pl-prog i { display: block; height: 100%; }
.pl-dep { font-family: var(--font-mono); font-size: 11px; padding: 1px 6px; border-radius: 3px; background: var(--bg-tertiary); border: 1px solid var(--border); color: var(--text-secondary); flex: none; white-space: nowrap; }
.pl-dep--open { color: var(--warning); }
.pl-dep--done { color: var(--status-ready); }
.pl-pill { font-size: 11px; padding: 1px 7px; border-radius: 9px; border: 1px solid; flex: none; white-space: nowrap; }
.pl-empty { color: var(--text-secondary); padding: var(--spacing-md); }
.pl-graph__title { margin: 0; font-size: var(--font-size-md, 14px); }
.pl-graph__hint { color: var(--text-secondary); font-size: var(--font-size-sm); margin: 4px 0 var(--spacing-sm); }
.pl-graph__detail { margin-top: var(--spacing-sm); padding: var(--spacing-sm); border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: var(--font-size-sm); }
.pl-graph__detail p { color: var(--text-secondary); margin: 4px 0 0; }
.pl-lane { fill: none; stroke-dasharray: 4 3; stroke-opacity: .5; }
.pl-lane__label { font-size: 11px; font-weight: 600; }
.pl-edge { stroke: var(--text-dim); fill: none; stroke-width: 1.5; }
.pl-node { cursor: pointer; }
.pl-node rect { fill: var(--bg-tertiary); stroke-width: 1.5; }
.pl-node rect.pl-node--selected { stroke: var(--accent) !important; stroke-width: 2.5; }
.pl-node rect.pl-node--done { stroke-dasharray: 6 3; }
.pl-node__meta { fill: var(--text-secondary); font-size: 11px; }
.pl-node__title { fill: var(--text-primary); font-size: 11px; }
</style>
