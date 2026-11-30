<script setup lang="ts">
/**
 * Planner list view (docs/directory-plans.md → List view): Outline or Status
 * rows, sequence identity on every row, a chain highlight for the selection
 * and an optional focus graph of just that chain or sequence.
 * The canvas stays available; this view is the default for large folders.
 */
import { computed, nextTick, ref, watch } from 'vue';
import type { PlanDependency, PlanItem, PlanSequence } from '../../../src/types/plan.js';
import type { ContextBindingTargetType, ContextNode } from '../../../src/types/context.js';
import PlanListRow from './PlanListRow.vue';
import { usePanelResize } from '../../composables/usePanelResize.js';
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
  contexts?: Array<ContextNode & { sequenceIds?: string[]; planIds?: string[] }>;
}>();

// Linking without drag (the canvas drags), so it also works from the gamepad.
const emit = defineEmits<{
  nodeClick: [id: string];
  editNode: [id: string];
  assignSequence: [planId: string, sequenceId: string | null];
  editSequence: [sequenceId: string];
  contextBind: [contextId: string, targetType: ContextBindingTargetType, targetId: string];
  contextUnbind: [contextId: string, targetType: ContextBindingTargetType, targetId: string];
  contextEdit: [contextId: string];
}>();

const STATUS_LABEL: Record<string, string> = {
  planning: 'Planning', ready: 'Ready', coding: 'Coding', review: 'Review', blocked: 'Blocked', done: 'Done', suggested: 'Suggested',
};

const source = computed<PlanListSource>(() => ({
  items: props.items, deps: props.deps, sequences: props.sequences, visibleIds: props.visibleIds, selectedId: props.selectedId,
}));
const graph = computed(() => buildPlanGraph(props.items, props.deps, props.sequences));
const rows = computed(() => listRows(source.value, graph.value));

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
    const next = navigatePlanList(source.value, dir, graph.value);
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

/**
 * The list/chain split: drag the bar to share width; the pane width persists
 * app-wide (a layout preference, not per folder). CSS clamps it to 75%.
 */
const { splitterRef: graphSplitterRef, panelRef: graphPaneRef } = usePanelResize({
  storageKey: 'plan-list:graph-width', fromRight: true, minWidth: 220,
});

/** What the side pane manages: the selected sequence, else the selected plan. */
const bindTarget = computed<{ type: ContextBindingTargetType; id: string } | null>(() =>
  selectedSequence.value ? { type: 'sequence', id: selectedSequence.value.id }
    : props.selectedId ? { type: 'plan', id: props.selectedId } : null);
const isBound = (ctx: { planIds?: string[]; sequenceIds?: string[] }, t: { type: ContextBindingTargetType; id: string }) =>
  (t.type === 'plan' ? ctx.planIds : ctx.sequenceIds)?.includes(t.id) ?? false;
const boundContexts = computed(() => bindTarget.value ? (props.contexts ?? []).filter(c => isBound(c, bindTarget.value!)) : []);
const unboundContexts = computed(() => bindTarget.value ? (props.contexts ?? []).filter(c => !isBound(c, bindTarget.value!)) : []);
function onBind(event: Event): void {
  const select = event.target as HTMLSelectElement;
  if (select.value && bindTarget.value) emit('contextBind', select.value, bindTarget.value.type, bindTarget.value.id);
  select.value = '';
}
function onMoveToSequence(event: Event): void {
  if (props.selectedId) emit('assignSequence', props.selectedId, (event.target as HTMLSelectElement).value || null);
}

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
        <button class="pl-chip focusable" @click="foldAll(source, graph)">Fold all</button>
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
              <button v-if="row.sequence" class="pl-chip focusable" title="Edit sequence" @click.stop="emit('editSequence', row.sequence.id)">✎</button>
              <span class="pl-prog"><i :style="{ width: `${row.total ? (row.done / row.total) * 100 : 0}%`, background: row.sequence?.color ?? 'var(--text-dim)' }"></i></span>
            </div>
            <PlanListRow
              v-else
              :item="row.item" :graph="graph" :row-class="rowClass(row.item.id)" :selected="row.item.id === selectedId"
              :depth="row.depth" :expanded="row.foldable ? !row.folded : undefined"
              @select="selectPlan" @edit="(id) => emit('editNode', id)"
            >
              <template #lead>
                <button v-if="row.foldable" class="pl-fold" :aria-label="row.folded ? 'Unfold' : 'Fold'" @click.stop="toggleFold(row.key)">{{ row.folded ? '▸' : '▾' }}</button>
                <span v-else class="pl-fold pl-fold--blank"></span>
              </template>
              <template #extra>
                <span v-if="row.alsoAfter.length" class="pl-also">also after {{ row.alsoAfter.map(labelOf).join(', ') }}</span>
                <span v-if="row.folded" class="pl-count">{{ row.hidden }} hidden · {{ row.hiddenOpen }} open<span v-if="row.holdsSelection" class="pl-inside"> ◆ selection inside</span></span>
              </template>
            </PlanListRow>
          </template>
        </template>

        <!-- Status: groups by lifecycle state, sequence pill on each row -->
        <template v-else>
          <template v-for="row in rows.status" :key="row.key">
            <div v-if="row.kind === 'group'" class="pl-group" @click="toggleFold(row.key)">
              {{ row.folded ? '▸' : '▾' }} {{ STATUS_LABEL[row.status] ?? row.status }} · {{ row.count }}
            </div>
            <PlanListRow
              v-else
              :item="row.item" :graph="graph" :row-class="rowClass(row.item.id)" :selected="row.item.id === selectedId"
              sequence-pill
              @select="selectPlan" @edit="(id) => emit('editNode', id)"
            />
          </template>
        </template>
        <p v-if="visibleIds.size === 0" class="pl-empty">No plans match the filters.</p>
      </div>

      <div v-if="planListState.graph || bindTarget" ref="graphSplitterRef" class="panel-splitter pl-splitter" role="separator" aria-orientation="vertical" title="Drag to resize" />
      <aside v-if="planListState.graph || bindTarget" ref="graphPaneRef" class="pl-graph" aria-label="Focus graph">
        <template v-if="focus || bindTarget">
          <h3 v-if="selectedSequence" class="pl-graph__title" :style="{ color: selectedSequence.color }">{{ selectedSequence.title }}</h3>
          <h3 v-else class="pl-graph__title">{{ focusedPlan?.humanId }} chain</h3>
          <p v-if="focus" class="pl-graph__hint">{{ focusIds!.size }} of {{ items.length }} plans · click a node to refocus</p>
          <svg v-if="focus" :width="focus.width" :height="focus.height" class="pl-graph__svg">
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
          <div v-if="bindTarget" class="pl-manage">
            <label v-if="focusedPlan && !selectedSequence" class="pl-manage__row">
              <span>Sequence</span>
              <select class="app-select app-select--secondary focusable" :value="focusedPlan.sequenceId ?? ''" aria-label="Move to sequence" @change="onMoveToSequence">
                <option value="">No sequence</option>
                <option v-for="seq in graph.sequences.values()" :key="seq.id" :value="seq.id">{{ seq.title }}</option>
              </select>
            </label>
            <div class="pl-manage__row"><span>Contexts</span><span v-if="!boundContexts.length" class="pl-graph__hint">none bound</span></div>
            <div v-for="ctx in boundContexts" :key="ctx.id" class="pl-ctx">
              <button class="pl-ctx__title focusable" title="Edit context" @click="emit('contextEdit', ctx.id)">{{ ctx.title }}</button>
              <span class="pl-graph__hint">{{ ctx.type }} · {{ ctx.permission }}</span>
              <button class="pl-chip focusable" @click="emit('contextUnbind', ctx.id, bindTarget.type, bindTarget.id)">Unbind</button>
            </div>
            <select v-if="unboundContexts.length" class="app-select app-select--secondary focusable" aria-label="Bind a context" value="" @change="onBind">
              <option value="" disabled>Bind a context…</option>
              <option v-for="ctx in unboundContexts" :key="ctx.id" :value="ctx.id">{{ ctx.title }}</option>
            </select>
          </div>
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
.pl-graph { width: 42%; min-width: 220px; max-width: 75%; flex: none; overflow: auto; padding: var(--spacing-sm); }
.pl-seq { display: flex; align-items: center; gap: var(--spacing-sm); padding: 6px var(--spacing-sm); background: var(--bg-secondary); border-bottom: 1px solid var(--border); border-left: 3px solid; cursor: pointer; position: sticky; top: 0; z-index: 1; }
.pl-seq--selected { background: var(--accent-tint); }
.pl-seq__title { font-weight: 600; white-space: nowrap; }
.pl-seq__mission { flex: 1; color: var(--text-secondary); font-size: var(--font-size-sm); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pl-group { padding: 5px var(--spacing-sm); font-size: 11px; letter-spacing: .06em; text-transform: uppercase; color: var(--text-secondary); background: var(--bg-secondary); border-bottom: 1px solid var(--border); cursor: pointer; position: sticky; top: 0; z-index: 1; }
.pl-fold { width: 16px; flex: none; background: none; border: 0; color: var(--text-secondary); cursor: pointer; padding: 0; }
.pl-fold:hover { color: var(--accent); }
.pl-also, .pl-count { font-size: 11px; color: var(--text-secondary); flex: none; }
.pl-inside { color: var(--accent); font-size: 11px; flex: none; }
.pl-prog { width: 70px; height: 5px; background: var(--bg-tertiary); border-radius: 3px; overflow: hidden; flex: none; }
.pl-prog i { display: block; height: 100%; }
.pl-pill { font-size: 11px; padding: 1px 7px; border-radius: 9px; border: 1px solid; flex: none; white-space: nowrap; }
.pl-manage { margin-top: var(--spacing-sm); display: flex; flex-direction: column; gap: var(--spacing-xs); font-size: var(--font-size-sm); }
.pl-manage__row { display: flex; align-items: center; gap: var(--spacing-sm); color: var(--text-secondary); }
.pl-ctx { display: flex; align-items: center; gap: var(--spacing-sm); }
.pl-ctx__title { background: none; border: 0; color: var(--text-primary); cursor: pointer; padding: 0; text-align: left; flex: 1; }
.pl-ctx__title:hover { color: var(--accent); }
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
