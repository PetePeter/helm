<script setup lang="ts">
import { sortByName } from '../../utils/sort-by-name.js';
import { beginDragGesture } from '../../drag-gesture.js';
import { computed, reactive, ref, watch, onUnmounted } from 'vue';
import { getDisplayTitle } from '../../types.js';
import { formatDate } from '../../utils/date-format.js';
import type { PlanDependency, PlanItem, PlanSequence } from '../../../src/types/plan.js';
import type { LayoutResult } from '../../plans/plan-layout.js';
import type { TriState } from '../../plans/plan-screen.js';
import PanelHeader from '../common/PanelHeader.vue';
import FilterChip from '../common/FilterChip.vue';
import EmptyState from '../common/EmptyState.vue';
import SplitActionButton from '../buttons/SplitActionButton.vue';
import SequencePanel from './SequencePanel.vue';
import PlanListView from './PlanListView.vue';
import PlanArchiveView from './PlanArchiveView.vue';
import { loadPlanListView, planListState, setPlanListOption } from '../../plans/plan-list-state.js';
import { visibleIdsOf } from '../../plans/plan-list-model.js';
import { isEditableElement } from '../../input/input-ownership.js';
import { getPlanStatusColor } from '../../state-colors.js';
import { taskCardLines } from '../../plans/task-card.js';
import {
  fitViewBox, resizeViewBox, savedFromViewBox, viewBoxFromSaved, type PaneSize, type SavedPlanView,
} from '../../plans/plan-viewport.js';
import { taskCardOf as taskCardSourceOf } from '../../../src/session/operator-tasks.js';

const NODE_W = 200;
const NODE_H = 102;
const CONNECTOR_R = 6;
const CONNECTOR_SNAP_TOLERANCE_PX = 16;
const EMPTY_SEQ_W = 260;
const EMPTY_SEQ_H = 80;

function filterState(value: unknown): TriState {
  if (value === true || value === 'yes') return 'yes';
  if (value === false || value === 'no') return 'no';
  return 'either';
}

const props = withDefaults(defineProps<{
  visible: boolean;
  dirPath: string;
  items: PlanItem[];
  deps: PlanDependency[];
  sequences?: PlanSequence[];
  layout: LayoutResult;
  selectedId: string | null;
  selectedIds?: Set<string>;
  notice?: string;
  relatedFocusRootId?: string | null;
  relatedFocusIds?: Set<string>;
  relatedTransientIds?: Set<string>;
  filters?: {
    types: { bug: TriState; feature: TriState; research: TriState; untyped: TriState };
    statuses: { planning: TriState; ready: TriState; coding: TriState; review: TriState; blocked: TriState; done: TriState; suggested: TriState };
    hasAttachment?: { yes: TriState; no: TriState };
  };
  attachmentHasAny?: Record<string, boolean>;
  /** Free-text title / plan-number filter. */
  textFilter?: string;
  /** Operator task plan id -> next check (epoch ms). */
  taskNextChecks?: Record<string, number>;
  /** Session id -> display name, for a task's builder. */
  sessionNames?: Record<string, string>;
  /** False where no session can be switched to (the pop-out): the builder shows as text. */
  canOpenSession?: boolean;
  canPopOut?: boolean;
  /** Planner directories for the header's project switcher; none hides it. */
  directories?: Array<{ name: string; path: string }>;
}>(), {
  sequences: () => [],
  directories: () => [],
  selectedIds: () => new Set<string>(),
  relatedFocusRootId: null,
  relatedFocusIds: () => new Set<string>(),
  relatedTransientIds: () => new Set<string>(),
  filters: () => ({
    types: { bug: 'either', feature: 'either', research: 'either', untyped: 'either' },
    statuses: { planning: 'either', ready: 'either', coding: 'either', review: 'either', blocked: 'either', done: 'either', suggested: 'either' },
    hasAttachment: { yes: 'either', no: 'either' },
  }),
  taskNextChecks: () => ({}),
  sessionNames: () => ({}),
  canOpenSession: true,
  canPopOut: true,
});

const emit = defineEmits<{
  close: [];
  switchDir: [dirPath: string];
  addNode: [];
  exportDir: [];
  openPlanExternal: [];
  cleanup: [];
  popOut: [];
  createSequence: [title: string, missionStatement: string];
  assignSequence: [planId: string, sequenceId: string | null];
  updateSequence: [id: string, updates: { title?: string; missionStatement?: string; order?: number }];
  deleteSequence: [id: string];
  deleteSequenceWithPlans: [id: string];
  nodeClick: [id: string, event?: MouseEvent];
  editNode: [id: string];
  applyNode: [id: string];
  completeNode: [id: string];
  deleteNode: [id: string];
  taskBuilder: [sessionId: string];
  taskWatch: [planRef: string];
  addDep: [fromId: string, toId: string];
  removeDep: [fromId: string, toId: string];
  toggleRelatedFocus: [];
  toggleTypeFilter: [type: 'bug' | 'feature' | 'research' | 'untyped'];
  toggleStatusFilter: [status: 'planning' | 'ready' | 'coding' | 'review' | 'blocked' | 'done' | 'suggested'];
  toggleHasAttachmentFilter: [value: 'yes' | 'no'];
  resetFilters: [];
  setTextFilter: [text: string];
}>();

const wrapperRef = ref<HTMLElement | null>(null);

// ── List view (docs/directory-plans.md → List view): per-folder view choice ──
watch(() => props.dirPath, (dir) => { if (dir) loadPlanListView(dir); }, { immediate: true });
const isListView = computed(() => planListState.view === 'list');
const isArchiveView = computed(() => planListState.view === 'archive');
const isCanvasView = computed(() => planListState.view === 'canvas');
/** Plans passing the filters: the layout only holds the filtered plans. */
const visiblePlanIds = computed(() => visibleIdsOf(props.layout));
const svgRef = ref<SVGSVGElement | null>(null);
const seqPanelRef = ref<InstanceType<typeof SequencePanel> | null>(null);
const viewBox = ref({ x: 0, y: 0, w: 800, h: 600 });
const isPanning = ref(false);
const panStart = ref({ x: 0, y: 0, vbx: 0, vby: 0 });

// ── Viewport: fixed zoom, persisted per directory (renderer/plans/plan-viewport.ts) ──

/** The svg's on-screen size, tracked so a pane resize reveals canvas instead of rescaling it. */
// Without ResizeObserver (jsdom) the pane is taken as a fixed 800x600.
const paneObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(([entry]) => {
  const next = { w: entry.contentRect.width, h: entry.contentRect.height };
  viewBox.value = resizeViewBox(viewBox.value, shownSize, next);
  if (next.w && next.h) shownSize = next;
  paneSize.value = next;
});
// The last real size: the pane may be resized while the canvas is off screen.
// Another folder's first view replaces the whole viewBox, so this never shapes it.
let shownSize: PaneSize = { w: 0, h: 0 };
const paneSize = ref<PaneSize>(paneObserver ? { w: 0, h: 0 } : { w: 800, h: 600 });
watch(svgRef, (svg, old) => {
  if (old) paneObserver?.unobserve(old);
  if (svg) paneObserver?.observe(svg);
  // Off screen the canvas has no size: its view is set and saved only while it is shown.
  else if (paneObserver) paneSize.value = { w: 0, h: 0 };
});

function viewportKey(dirPath: string): string {
  // v2: zoom + absolute position; v1 stored fractions of the content size.
  return `plan-viewport-v2:${btoa(dirPath)}`;
}

function savePlanViewport(dirPath: string): void {
  if (!dirPath || !paneSize.value.w) return;
  try {
    localStorage.setItem(viewportKey(dirPath), JSON.stringify(savedFromViewBox(viewBox.value, paneSize.value)));
  } catch { /* quota exceeded — ignore */ }
}

function loadPlanViewport(dirPath: string): SavedPlanView | null {
  if (!dirPath) return null;
  try {
    const raw = localStorage.getItem(viewportKey(dirPath));
    const saved = raw ? JSON.parse(raw) as SavedPlanView : null;
    return saved && saved.zoom > 0 ? saved : null;
  } catch { return null; }
}

let viewportSaveTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleViewportSave(): void {
  if (viewportSaveTimer) clearTimeout(viewportSaveTimer);
  viewportSaveTimer = setTimeout(() => {
    viewportSaveTimer = null;
    savePlanViewport(props.dirPath);
  }, 300);
}
const dragState = ref<{ fromId: string; x: number; y: number } | null>(null);
const seqDragState = ref<{ ids: string[]; x: number; y: number; hoveredSeqId: string | null } | null>(null);


const nodeMap = computed(() => {
  const map = new Map<string, LayoutResult['nodes'][number]>();
  for (const node of props.layout.nodes) map.set(node.id, node);
  return map;
});

const positionedItems = computed(() =>
  props.items
    .map((item) => {
      const layoutNode = nodeMap.value.get(item.id);
      return layoutNode ? { ...item, ...layoutNode } : null;
    })
    .filter((item): item is NonNullable<typeof item> => item !== null),
);

const selectedItem = computed(() =>
  props.selectedId ? props.items.find((item) => item.id === props.selectedId) ?? null : null,
);

const sequenceBoxes = computed(() => {
  const populated: { sequence: PlanSequence; x: number; y: number; width: number; height: number; isEmpty: false }[] = [];
  const empty: { sequence: PlanSequence; x: number; y: number; width: number; height: number; isEmpty: true }[] = [];

  for (const sequence of props.sequences) {
    const nodes = positionedItems.value.filter((item) => item.sequenceId === sequence.id);
    if (nodes.length > 0) {
      const minX = Math.min(...nodes.map((node) => node.x)) - 30;
      const minY = Math.min(...nodes.map((node) => node.y)) - 42;
      const maxX = Math.max(...nodes.map((node) => node.x + NODE_W)) + 30;
      const maxY = Math.max(...nodes.map((node) => node.y + NODE_H)) + 26;
      populated.push({ sequence, x: minX, y: minY, width: maxX - minX, height: maxY - minY, isEmpty: false });
    } else {
      empty.push({ sequence, x: 0, y: 0, width: EMPTY_SEQ_W, height: EMPTY_SEQ_H, isEmpty: true });
    }
  }

  const emptyRowY = Math.max(props.layout.height, 600) + 80;
  const emptyCols = Math.max(1, Math.floor((Math.max(props.layout.width, 800) - 40) / (EMPTY_SEQ_W + 20)));
  for (let i = 0; i < empty.length; i++) {
    empty[i]!.x = 20 + (i % emptyCols) * (EMPTY_SEQ_W + 20);
    empty[i]!.y = emptyRowY + Math.floor(i / emptyCols) * (EMPTY_SEQ_H + 16);
  }

  return [...populated, ...empty] as Array<{ sequence: PlanSequence; x: number; y: number; width: number; height: number; isEmpty: boolean }>;
});

const canvasBounds = computed(() => {
  let width = Math.max(props.layout.width, 800);
  let height = Math.max(props.layout.height, 600);
  for (const box of sequenceBoxes.value) {
    width = Math.max(width, box.x + box.width + 40);
    height = Math.max(height, box.y + box.height + 40);
  }
  return { width, height };
});

const unlinkedZone = computed(() => {
  const hasSequences = props.sequences.length > 0;
  const unlinkedNodes = positionedItems.value.filter(i => !i.sequenceId);
  if (!hasSequences || unlinkedNodes.length === 0) return null;
  const minX = Math.min(...unlinkedNodes.map(n => n.x));
  const minY = Math.min(...unlinkedNodes.map(n => n.y));
  return { x: minX, y: minY - 30 };
});

const relatedFocusActive = computed(() => !!props.relatedFocusRootId);

const relatedForegroundIds = computed(() => {
  const ids = new Set(props.relatedFocusIds ?? []);
  for (const id of props.relatedTransientIds ?? []) ids.add(id);
  return ids;
});

const dragPath = computed(() => {
  if (!dragState.value) return '';
  const from = nodeMap.value.get(dragState.value.fromId);
  if (!from) return '';
  const x1 = from.x + NODE_W;
  const y1 = from.y + NODE_H / 2;
  const x2 = dragState.value.x;
  const y2 = dragState.value.y;
  return `M ${x1} ${y1} L ${x2} ${y2}`;
});


// Set the view on open / directory change only — never on content or pane
// size changes, which would rescale the plan under the user.
let viewSetFor: string | null = null;
watch(() => [props.visible, props.dirPath, paneSize.value.w > 0] as const, ([visible, dirPath, sized]) => {
  if (!visible || !sized || viewSetFor === dirPath) return;
  viewSetFor = dirPath;
  const saved = loadPlanViewport(dirPath);
  const restored = saved ? viewBoxFromSaved(saved, paneSize.value) : null;
  const bounds = canvasBounds.value;
  // A saved view entirely off the content (plans moved) falls back to fitting it.
  const onContent = restored && restored.x + restored.w > 0 && restored.y + restored.h > 0
    && restored.x < bounds.width && restored.y < bounds.height;
  viewBox.value = onContent ? restored : fitViewBox(bounds, paneSize.value);
}, { immediate: true });

watch([() => viewBox.value.x, () => viewBox.value.y, () => viewBox.value.w, () => viewBox.value.h], () => {
  if (props.visible && !isPanning.value) scheduleViewportSave();
});
watch(isPanning, (panning) => {
  if (!panning && props.visible) savePlanViewport(props.dirPath);
});

function getNodeColor(status: string): string {
  return getPlanStatusColor(status);
}

function connectorPoint(id: string, side: 'in' | 'out'): { x: number; y: number } | null {
  const node = nodeMap.value.get(id);
  if (!node) return null;
  return {
    x: side === 'out' ? node.x + NODE_W : node.x,
    y: node.y + NODE_H / 2,
  };
}

function depPath(dep: PlanDependency): string {
  const from = connectorPoint(dep.fromId, 'out');
  const to = connectorPoint(dep.toId, 'in');
  if (!from || !to) return '';
  const cpx = (from.x + to.x) / 2;
  const my = (from.y + to.y) / 2;
  return `M ${from.x} ${from.y} Q ${cpx} ${from.y}, ${cpx} ${my} Q ${cpx} ${to.y}, ${to.x} ${to.y}`;
}

function isRelatedBackground(id: string): boolean {
  return relatedFocusActive.value && !relatedForegroundIds.value.has(id);
}

function isDepRelatedBackground(dep: PlanDependency): boolean {
  return isRelatedBackground(dep.fromId) || isRelatedBackground(dep.toId);
}

function wrapperPoint(clientX: number, clientY: number): { x: number; y: number } {
  const rect = wrapperRef.value?.getBoundingClientRect();
  if (!rect) return { x: clientX, y: clientY };
  return {
    x: ((clientX - rect.left) / (rect.width || 1)) * viewBox.value.w + viewBox.value.x,
    y: ((clientY - rect.top) / (rect.height || 1)) * viewBox.value.h + viewBox.value.y,
  };
}

function applyMatrix(matrix: DOMMatrix, x: number, y: number): { x: number; y: number } {
  return {
    x: matrix.a * x + matrix.c * y + matrix.e,
    y: matrix.b * x + matrix.d * y + matrix.f,
  };
}

function svgPoint(clientX: number, clientY: number): { x: number; y: number } {
  const svg = svgRef.value;
  const matrix = svg && typeof svg.getScreenCTM === 'function' ? svg.getScreenCTM() : null;
  const inverse = matrix?.inverse?.() ?? null;
  return inverse ? applyMatrix(inverse, clientX, clientY) : wrapperPoint(clientX, clientY);
}

function connectorClientPoint(x: number, y: number): { x: number; y: number } {
  const svg = svgRef.value;
  const matrix = svg && typeof svg.getScreenCTM === 'function' ? svg.getScreenCTM() : null;
  if (matrix) return applyMatrix(matrix, x, y);
  const rect = wrapperRef.value?.getBoundingClientRect();
  if (!rect) return { x, y };
  return {
    x: ((x - viewBox.value.x) / viewBox.value.w) * (rect.width || 1) + rect.left,
    y: ((y - viewBox.value.y) / viewBox.value.h) * (rect.height || 1) + rect.top,
  };
}

function findSnapTarget(clientX: number, clientY: number, fromId: string): string | null {
  let best: { id: string; distance: number } | null = null;
  for (const node of props.layout.nodes) {
    if (node.id === fromId) continue;
    const point = connectorClientPoint(node.x, node.y + NODE_H / 2);
    const distance = Math.hypot(clientX - point.x, clientY - point.y);
    if (distance > CONNECTOR_SNAP_TOLERANCE_PX) continue;
    if (!best || distance < best.distance) {
      best = { id: node.id, distance };
    }
  }
  return best?.id ?? null;
}

function onCanvasMouseDown(e: MouseEvent): void {
  const target = e.target as Element;
  if (target.closest('.plan-node') || target.closest('.plan-arrow')) return;
  if (!trackGesture(e)) return;
  isPanning.value = true;
  panStart.value = {
    x: e.clientX,
    y: e.clientY,
    vbx: viewBox.value.x,
    vby: viewBox.value.y,
  };
}

function onCanvasMouseMove(e: MouseEvent): void {
  if (dragState.value) {
    dragState.value = {
      ...dragState.value,
      ...svgPoint(e.clientX, e.clientY),
    };
    return;
  }
  if (seqDragState.value) {
    const pt = svgPoint(e.clientX, e.clientY);
    seqDragState.value = {
      ...seqDragState.value,
      x: pt.x,
      y: pt.y,
      hoveredSeqId: findSeqBoxAtPoint(pt.x, pt.y),
    };
    return;
  }
  if (!isPanning.value || !wrapperRef.value) return;
  const rect = wrapperRef.value.getBoundingClientRect();
  const sx = viewBox.value.w / (rect.width || 1);
  const sy = viewBox.value.h / (rect.height || 1);
  viewBox.value = {
    ...viewBox.value,
    x: panStart.value.vbx - (e.clientX - panStart.value.x) * sx,
    y: panStart.value.vby - (e.clientY - panStart.value.y) * sy,
  };
}

function onCanvasMouseUp(e: MouseEvent): void {
  if (dragState.value) {
    const targetId = findSnapTarget(e.clientX, e.clientY, dragState.value.fromId);
    if (targetId && targetId !== dragState.value.fromId) {
      emit('addDep', dragState.value.fromId, targetId);
    }
    dragState.value = null;
  }
  if (seqDragState.value) {
    if (seqDragState.value.hoveredSeqId) {
      for (const id of seqDragState.value.ids) {
        emit('assignSequence', id, seqDragState.value.hoveredSeqId);
      }
    }
    seqDragState.value = null;
  }
  isPanning.value = false;
}

function onCanvasWheel(e: WheelEvent): void {
  e.preventDefault();
  if (!wrapperRef.value) return;
  const rect = wrapperRef.value.getBoundingClientRect();
  const scale = e.deltaY > 0 ? 1.1 : 0.9;
  const mx = ((e.clientX - rect.left) / (rect.width || 1)) * viewBox.value.w + viewBox.value.x;
  const my = ((e.clientY - rect.top) / (rect.height || 1)) * viewBox.value.h + viewBox.value.y;
  viewBox.value = {
    w: viewBox.value.w * scale,
    h: viewBox.value.h * scale,
    x: mx - ((e.clientX - rect.left) / (rect.width || 1)) * viewBox.value.w * scale,
    y: my - ((e.clientY - rect.top) / (rect.height || 1)) * viewBox.value.h * scale,
  };
}

/** Route the rest of a canvas drag through the window so it can't stall on a text selection. */
function trackGesture(e: MouseEvent): boolean {
  return beginDragGesture(e, { onMove: onCanvasMouseMove, onEnd: onCanvasMouseUp });
}

function startDragConnection(id: string, e: MouseEvent): void {
  e.stopPropagation();
  if (!trackGesture(e)) return;
  dragState.value = {
    fromId: id,
    ...svgPoint(e.clientX, e.clientY),
  };
}

function onNodeBodyMouseDown(id: string, e: MouseEvent): void {
  if ((e.target as Element).closest('.plan-node__connector')) return;
  e.stopPropagation();
  focusPlanScreen();
  if (!trackGesture(e)) return;
  const ids = props.selectedIds.has(id) ? [...props.selectedIds] : [id];
  const pt = svgPoint(e.clientX, e.clientY);
  seqDragState.value = { ids, x: pt.x, y: pt.y, hoveredSeqId: null };
}

function findSeqBoxAtPoint(x: number, y: number): string | null {
  for (const box of sequenceBoxes.value) {
    if (x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height) {
      return box.sequence.id;
    }
  }
  return null;
}

function unlinkFromSequence(id: string, e: MouseEvent): void {
  e.stopPropagation();
  emit('assignSequence', id, null);
}

const ADD_ITEMS = [
  { value: 'plan', label: 'Add Plan' },
  { value: 'sequence', label: 'Add Sequence' },
] as const satisfies readonly { value: string; label: string }[];

function handleAddSelection(value: 'plan' | 'sequence'): void {
  if (value === 'plan') emit('addNode');
  else seqPanelRef.value?.openCreate();
}

function focusPlanScreen(): void {
  wrapperRef.value?.focus({ preventScroll: true });
}

function shouldIgnoreDeleteKey(): boolean {
  const active = document.activeElement;
  if (active && active !== wrapperRef.value && isEditableElement(active)) return true;
  return Boolean(document.querySelector('.modal-overlay.modal--visible, .scheduled-tasks-tab--popup, .scheduler-popup-backdrop'));
}

function onPlanKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Delete' && event.key !== 'Del') return;
  if (shouldIgnoreDeleteKey()) return;

  if (props.selectedIds.size > 1) return;
  const selectedPlanId = props.selectedIds.size === 1 ? [...props.selectedIds][0] : props.selectedId;
  if (!selectedPlanId) return;
  event.preventDefault();
  emit('deleteNode', selectedPlanId);
}

onUnmounted(() => {
  if (viewportSaveTimer) clearTimeout(viewportSaveTimer);
  paneObserver?.disconnect();
});

/** An operator task's card lines, in place of its description. */
function taskCardOf(item: PlanItem) {
  const card = taskCardSourceOf(
    item.id,
    item.task ?? {},
    (id) => props.sessionNames[id],
    (id) => props.taskNextChecks[id],
  );
  return taskCardLines(card, Date.now());
}

/** The project switcher lists projects A–Z (case-insensitive), whatever order the config holds. */
const sortedDirectories = computed(() => sortByName(props.directories ?? []));
</script>

<template>
  <div
    v-show="visible"
    class="plan-screen"
    :class="{ visible }"
    @mousedown="focusPlanScreen"
  >
    <PanelHeader title="Plans" :subtitle="dirPath" icon="📋">
      <template v-if="directories.length" #subtitle>
        <select
          class="plan-header__project"
          :value="dirPath"
          title="Switch project"
          @change="emit('switchDir', ($event.target as HTMLSelectElement).value)"
        >
          <option v-for="dir in sortedDirectories" :key="dir.path" :value="dir.path" :title="dir.path">{{ dir.name }}</option>
        </select>
      </template>
      <template #actions>
        <div class="plan-header__controls">
          <button class="plan-header__btn" @click="emit('close')">← Back</button>
          <div class="plan-view-toggle" role="group" aria-label="Planner view">
            <button class="plan-header__btn plan-header__btn--secondary" :class="{ 'plan-view-toggle--on': isListView }" title="List view" @click="setPlanListOption('view', 'list')">☰ List</button>
            <button class="plan-header__btn plan-header__btn--secondary" :class="{ 'plan-view-toggle--on': isCanvasView }" title="Canvas view" @click="setPlanListOption('view', 'canvas')">⌗ Canvas</button>
            <button class="plan-header__btn plan-header__btn--secondary" :class="{ 'plan-view-toggle--on': isArchiveView }" title="Archive (read-only)" @click="setPlanListOption('view', 'archive')">🗄 Archive</button>
          </div>
          <SplitActionButton label="+ Add" :items="[...ADD_ITEMS]" @primary="emit('addNode')" @select="handleAddSelection" />
          <button
            class="plan-header__btn plan-header__btn--secondary"
            :disabled="!selectedId && !relatedFocusActive"
            title="Focus related plans (F)"
            @click="emit('toggleRelatedFocus')"
          >{{ relatedFocusActive ? 'Clear Focus' : 'Focus Related' }}</button>
          <button
            v-if="canPopOut"
            class="plan-header__btn plan-header__btn--secondary"
            title="Open this planner in a detached window"
            @click="emit('popOut')"
          >↗ Pop Out</button>
          <button class="plan-header__btn plan-header__btn--secondary" @click="emit('openPlanExternal')" title="Open selected plan as Markdown (read-only)">📄 Open Plan</button>
          <button class="plan-header__btn plan-header__btn--secondary" @click="emit('exportDir')">⬆ Export Dir</button>
          <button
            class="plan-header__btn plan-header__btn--secondary"
            title="Archive completed plans and empty sequences"
            @click="emit('cleanup')"
          >Clear unused</button>
          <span v-if="notice" class="plan-notice plan-notice--visible">{{ notice }}</span>
        </div>
      </template>

      <template #toolbar>
        <div v-if="!isArchiveView" class="plan-header__filters">
          <input
            class="plan-header__text-filter"
            type="search"
            placeholder="Filter title or #…"
            aria-label="Filter plans by title or number"
            :value="textFilter ?? ''"
            @input="emit('setTextFilter', ($event.target as HTMLInputElement).value)"
            @keydown.esc.stop.prevent="emit('setTextFilter', '')"
          />
          <span class="plan-header__filter-sep">|</span>
          <FilterChip class="plan-header__chip" :class="filterState(filters.types.bug)" :state="filterState(filters.types.bug)" label="Bug" @update:state="emit('toggleTypeFilter', 'bug')" />
          <FilterChip class="plan-header__chip" :class="filterState(filters.types.feature)" :state="filterState(filters.types.feature)" label="Feature" @update:state="emit('toggleTypeFilter', 'feature')" />
          <FilterChip class="plan-header__chip" :class="filterState(filters.types.research)" :state="filterState(filters.types.research)" label="Research" @update:state="emit('toggleTypeFilter', 'research')" />
          <FilterChip class="plan-header__chip" :class="filterState(filters.types.untyped)" :state="filterState(filters.types.untyped)" label="Untyped" @update:state="emit('toggleTypeFilter', 'untyped')" />
          <span class="plan-header__filter-sep">|</span>
          <FilterChip class="plan-header__chip" :class="filterState(filters.statuses.planning)" :state="filterState(filters.statuses.planning)" label="Planning" @update:state="emit('toggleStatusFilter', 'planning')" />
          <FilterChip class="plan-header__chip" :class="filterState(filters.statuses.ready)" :state="filterState(filters.statuses.ready)" label="Ready" @update:state="emit('toggleStatusFilter', 'ready')" />
          <FilterChip class="plan-header__chip" :class="filterState(filters.statuses.coding)" :state="filterState(filters.statuses.coding)" label="Coding" @update:state="emit('toggleStatusFilter', 'coding')" />
          <FilterChip class="plan-header__chip" :class="filterState(filters.statuses.review)" :state="filterState(filters.statuses.review)" label="Review" @update:state="emit('toggleStatusFilter', 'review')" />
          <FilterChip class="plan-header__chip" :class="filterState(filters.statuses.blocked)" :state="filterState(filters.statuses.blocked)" label="Blocked" @update:state="emit('toggleStatusFilter', 'blocked')" />
          <FilterChip class="plan-header__chip" :class="filterState(filters.statuses.done)" :state="filterState(filters.statuses.done)" label="Done" @update:state="emit('toggleStatusFilter', 'done')" />
          <FilterChip class="plan-header__chip" :class="filterState(filters.statuses.suggested)" :state="filterState(filters.statuses.suggested)" label="Suggested" @update:state="emit('toggleStatusFilter', 'suggested')" />
          <span class="plan-header__filter-sep">|</span>
          <FilterChip class="plan-header__chip" :class="filterState(filters.hasAttachment?.yes)" :state="filterState(filters.hasAttachment?.yes)" label="Has" @update:state="emit('toggleHasAttachmentFilter', 'yes')" />
          <FilterChip class="plan-header__chip" :class="filterState(filters.hasAttachment?.no)" :state="filterState(filters.hasAttachment?.no)" label="None" @update:state="emit('toggleHasAttachmentFilter', 'no')" />
          <span class="plan-header__filter-sep">|</span>
          <button class="plan-header__btn plan-header__btn--reset" title="Reset filters" @click="emit('resetFilters')">↺</button>
        </div>
      </template>
    </PanelHeader>

    <PlanListView
      v-if="isListView"
      :items="items"
      :deps="deps"
      :sequences="sequences"
      :visible-ids="visiblePlanIds"
      :selected-id="selectedId"
      @node-click="(id) => emit('nodeClick', id)"
      @edit-node="(id) => emit('editNode', id)"
      @assign-sequence="(planId, seqId) => emit('assignSequence', planId, seqId)"
      @edit-sequence="(seqId) => seqPanelRef?.openEdit(sequences.find((s) => s.id === seqId))"
      @keydown="onPlanKeydown"
    />
    <PlanArchiveView v-if="isArchiveView" :dir-path="dirPath" />
    <div
      v-if="isCanvasView"
      ref="wrapperRef"
      class="plan-canvas"
      tabindex="0"
      @mousedown="onCanvasMouseDown"
      @keydown="onPlanKeydown"
      @wheel="onCanvasWheel"
    >
      <svg
        ref="svgRef"
        :viewBox="`${viewBox.x} ${viewBox.y} ${viewBox.w} ${viewBox.h}`"
      >
        <defs>
          <marker id="arrowhead" markerWidth="10" markerHeight="7" refX="10" refY="3.5" orient="auto">
            <polygon points="0 0, 10 3.5, 0 7" fill="var(--text-dim)" />
          </marker>
        </defs>

        <g
          v-for="box in sequenceBoxes"
          :key="box.sequence.id"
          class="plan-sequence-lane"
          :class="{
            'plan-sequence-lane--empty': box.isEmpty,
            'plan-sequence-lane--drop-target': seqDragState?.hoveredSeqId === box.sequence.id,
          }"
          :transform="`translate(${box.x}, ${box.y})`"
        >
          <rect
            :width="box.width"
            :height="box.height"
            rx="8"
            ry="8"
          />
          <foreignObject x="10" y="8" :width="Math.max(120, box.width - 44)" height="28">
            <div
              xmlns="http://www.w3.org/1999/xhtml"
              class="plan-sequence-lane__title"
            >
              {{ box.sequence.title }}
            </div>
          </foreignObject>
          <g
            class="plan-seq-edit-btn"
            :transform="`translate(${box.width - 30}, 6)`"
            @mousedown.stop
            @click.stop="seqPanelRef?.openEdit(box.sequence)"
          >
            <title>Edit sequence</title>
            <rect width="22" height="20" rx="4" pointer-events="all" />
            <text x="11" y="14" text-anchor="middle">✎</text>
          </g>
          <text
            v-if="box.isEmpty"
            class="plan-sequence-lane__placeholder"
            x="50%"
            y="55%"
            text-anchor="middle"
          >Drop plans here</text>
        </g>

        <text
          v-if="unlinkedZone"
          class="plan-unlinked-label"
          :x="unlinkedZone.x"
          :y="unlinkedZone.y"
        >Unlinked</text>

        <path
          v-for="dep in deps"
          :key="`${dep.fromId}-${dep.toId}`"
          class="plan-arrow"
          :class="{ 'plan-arrow--related-background': isDepRelatedBackground(dep) }"
          :d="depPath(dep)"
          fill="none"
          stroke="var(--text-dim)"
          stroke-width="1.5"
          marker-end="url(#arrowhead)"
          @click.stop="emit('removeDep', dep.fromId, dep.toId)"
        />

        <path
          v-if="dragPath"
          class="plan-drag-line"
          :d="dragPath"
          fill="none"
          stroke="var(--accent)"
          stroke-width="2"
          stroke-dasharray="6 3"
        />


        <g
          v-for="item in positionedItems"
          :key="item.id"
          class="plan-node"
          :class="{
            'plan-node--selected': item.id === selectedId,
            'plan-node--multiselected': selectedIds.has(item.id) && item.id !== selectedId,
            'plan-node--done': item.status === 'done',
            'plan-node--related-background': isRelatedBackground(item.id),
            'plan-node--related-transient': relatedTransientIds.has(item.id),
          }"
          :data-id="item.id"
          :transform="`translate(${item.x}, ${item.y})`"
          @click.stop="emit('nodeClick', item.id, $event)"
          @dblclick.stop="emit('editNode', item.id)"
          @mousedown="onNodeBodyMouseDown(item.id, $event)"
        >
          <rect
            width="200"
            height="102"
            rx="10"
            ry="10"
            fill="var(--bg-tertiary)"
            stroke="var(--border)"
            stroke-width="1.5"
          />
          <circle
            cx="18"
            cy="18"
            r="7"
            :fill="getNodeColor(item.status)"
          />
          <foreignObject x="32" y="6" width="160" height="20">
            <div xmlns="http://www.w3.org/1999/xhtml" class="plan-node__title">{{ getDisplayTitle(item.title, item.type) }}</div>
          </foreignObject>
          <foreignObject x="8" y="26" width="184" height="14">
            <div xmlns="http://www.w3.org/1999/xhtml" class="plan-node__meta">
              {{ item.humanId || 'Plan' }} · <template v-if="item.size">{{ item.size }} · </template>{{ item.status }} · C {{ formatDate(item.createdAt) }} · S {{ formatDate(item.stateUpdatedAt || item.updatedAt) }}
            </div>
          </foreignObject>
          <foreignObject x="8" y="42" width="184" :height="item.stateInfo ? 24 : 34">
            <div v-if="item.task" xmlns="http://www.w3.org/1999/xhtml" class="plan-node__task">
              <div class="plan-node__task-line">
                <template v-if="taskCardOf(item).builder">
                  <button
                    v-if="canOpenSession && item.task.builderSessionId"
                    type="button"
                    class="plan-node__task-link"
                    title="Go to the builder session"
                    @click.stop="emit('taskBuilder', item.task.builderSessionId)"
                  >👷 {{ taskCardOf(item).builder }}</button>
                  <span v-else>👷 {{ taskCardOf(item).builder }}</span>
                </template>
                <button
                  v-if="item.task.watchPlanId"
                  type="button"
                  class="plan-node__task-link"
                  title="Open the watched plan"
                  @click.stop="emit('taskWatch', item.task.watchPlanId)"
                >📋 {{ item.task.watchPlanId }}</button>
              </div>
              <div class="plan-node__task-line">
                <span>⏰ {{ taskCardOf(item).nextCheck }}</span>
                <span v-if="item.task.waitingOn">⏳ {{ item.task.waitingOn }}</span>
              </div>
            </div>
            <div v-else xmlns="http://www.w3.org/1999/xhtml" class="plan-node__desc">{{ item.description }}</div>
          </foreignObject>
          <foreignObject v-if="item.stateInfo || attachmentHasAny?.[item.id]" x="8" y="78" width="184" height="18">
            <div xmlns="http://www.w3.org/1999/xhtml" class="plan-node__bottom-row">
              <div v-if="item.stateInfo" class="plan-node__state-info">{{ item.stateInfo }}</div>
              <div class="plan-node__bottom-badges">
                <span v-if="attachmentHasAny?.[item.id]" class="plan-node__attachment-badge">📎</span>
              </div>
            </div>
          </foreignObject>
          <g
            v-if="item.sequenceId"
            class="plan-node__unlink"
            @mousedown.stop
            @click.stop="unlinkFromSequence(item.id, $event)"
          >
            <title>Unlink from sequence</title>
            <circle cx="190" cy="12" r="8" />
            <path d="M185 12h4" />
            <path d="M191 12h4" />
            <path d="M188.5 9.5l3 5" />
          </g>
          <circle
            class="plan-node__connector plan-node__connector--in"
            cx="0"
            cy="51"
            :r="CONNECTOR_R"
            fill="var(--border)"
            stroke="var(--text-dim)"
            stroke-width="1"
          />
          <circle
            class="plan-node__connector plan-node__connector--out"
            cx="200"
            cy="51"
            :r="CONNECTOR_R"
            fill="var(--border)"
            stroke="var(--text-dim)"
            stroke-width="1"
            @mousedown.stop="startDragConnection(item.id, $event)"
          />
        </g>

      </svg>
      <div v-if="items.length === 0" class="plan-canvas-empty-overlay">
        <EmptyState title="No plan items yet" hint="Click + Add or press Y to create your first item" />
      </div>
    </div>

    <div v-if="isArchiveView" class="plan-controls-hint">
      <span>↑↓ select</span>
      <span>A open / close</span>
      <span>B close</span>
    </div>
    <div v-else-if="isListView" class="plan-controls-hint">
      <span>↑↓ select</span>
      <span>← fold / → unfold</span>
      <span>A edit</span>
      <span>Y add</span>
      <span>X archive</span>
      <span>Double click edit</span>
      <span>Click a sequence header to focus it</span>
    </div>
    <div v-else class="plan-controls-hint">
      <span>Y add</span>
      <span>A edit</span>
      <span>X archive</span>
      <span>B back or deselect</span>
      <span>Double click edit</span>
      <span>Drag node to sequence</span>
      <span>Drag connector to link</span>
      <span>F focus related</span>
    </div>

    <div v-if="selectedItem" class="plan-inspector">
      <div class="plan-inspector__header">
        <span class="plan-inspector__title">{{ selectedItem?.title }}</span>
      </div>
    </div>

    <SequencePanel
      ref="seqPanelRef"
      :sequences="sequences"
      :selected-item="selectedItem"
      @create-sequence="(title, mission) => emit('createSequence', title, mission)"
      @update-sequence="(id, u) => emit('updateSequence', id, u)"
      @delete-sequence="(id) => emit('deleteSequence', id)"
      @delete-sequence-with-plans="(id) => emit('deleteSequenceWithPlans', id)"
    />
  </div>
</template>

<style scoped>
/*
 * PlanScreen owns the plan canvas, header, nodes, sequences, arrows,
 * inspector, notices, and controls-hint class families.
 * The plan-header__chip family remains global because SkillsTab.vue also
 * renders it. Sequence modal styles live in SequencePanel.vue because its
 * modal is teleported to body.
 */
.plan-screen {
  display: none;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  background: var(--bg-primary);
}
.plan-screen.visible {
  display: flex;
}

.plan-header__btn,
.plan-header__project {
  padding: 4px 12px;
  background: var(--bg-tertiary);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  cursor: pointer;
  font-size: 12px;
}
.plan-header__btn:focus-visible,
.plan-header__project:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 2px;
}
.plan-header__btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.plan-header__btn:disabled:hover {
  background: var(--bg-tertiary);
  border-color: var(--border);
  color: var(--text-dim);
}
.plan-header__btn:hover {
  background: var(--bg-hover);
  border-color: var(--accent);
  color: var(--accent);
}

.plan-header__btn--secondary {
  border-color: var(--text-dim);
  color: var(--text-secondary);
}

.plan-header__btn--secondary:hover {
  border-color: var(--accent);
  color: var(--accent);
}

.plan-header__controls {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}

.plan-header__filters {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  background: var(--bg-tertiary);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  flex-wrap: wrap;
}
.plan-header__filters :deep(.filter-chip) {
  font-size: var(--font-size-xs);
}
.plan-header__text-filter {
  width: 160px;
  padding: 2px 6px;
  font-size: var(--font-size-xs);
  color: var(--text-primary);
  background: var(--bg-primary);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}
.plan-header__text-filter:focus-visible {
  outline: none;
  border-color: var(--accent);
}
.plan-header__filter-sep {
  color: var(--text-dim);
  font-size: 12px;
  padding: 0 2px;
  user-select: none;
}
.plan-header__btn--reset {
  padding: 2px 6px;
  font-size: 13px;
  line-height: 1;
  margin-left: 4px;
}

.plan-notice {
  font-size: 12px;
  color: var(--accent);
  opacity: 0;
  transition: opacity 0.2s;
  white-space: nowrap;
}

.plan-notice--visible {
  opacity: 1;
}

.plan-view-toggle { display: inline-flex; gap: 2px; }
.plan-view-toggle--on { border-color: var(--accent) !important; color: var(--accent) !important; }
.plan-canvas {
  position: relative;
  flex: 1;
  overflow: hidden;
  cursor: grab;
}
.plan-canvas:active {
  cursor: grabbing;
}
.plan-canvas svg {
  width: 100%;
  height: 100%;
}

.plan-node { cursor: pointer; }
.plan-node:hover rect { stroke-width: 2; }
.plan-node--selected rect { stroke-width: 2.5; stroke: var(--accent) !important; }
.plan-node--done { opacity: 0.5; }
.plan-node--done .plan-node__title { text-decoration: line-through; }
.plan-node--related-background:not(.plan-node--selected) {
  opacity: 0.24;
  filter: grayscale(0.8);
}
.plan-node--related-background:not(.plan-node--selected) rect {
  stroke-dasharray: 4 4;
}
.plan-node--related-transient:not(.plan-node--selected) rect {
  stroke: var(--accent);
  stroke-dasharray: 5 3;
}

.plan-node__title {
  color: var(--text-primary);
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  line-height: 20px;
  pointer-events: none;
  user-select: none;
}

.plan-node__meta {
  color: var(--text-secondary);
  font-size: var(--font-size-xs);
  line-height: 14px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  pointer-events: none;
  user-select: none;
}

.plan-node__task {
  color: var(--text-primary);
  font-size: 11px;
  line-height: 13px;
  overflow: hidden;
}
.plan-node__task-line {
  display: flex;
  gap: 6px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.plan-node__task-link {
  cursor: pointer;
  color: var(--accent);
  background: none;
  border: none;
  padding: 0;
  font: inherit;
  overflow: hidden;
  text-overflow: ellipsis;
}
.plan-node__task-link:focus-visible { outline: 1px solid var(--accent); }
.plan-node__task-link:hover { text-decoration: underline; }
.plan-node__desc {
  color: var(--text-primary);
  font-size: 11px;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  line-height: 13px;
  pointer-events: none;
  user-select: none;
  word-break: break-word;
}

.plan-node__state-info {
  color: var(--text-secondary);
  font-size: 10px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  line-height: 18px;
  pointer-events: none;
  user-select: none;
}

.plan-sequence-lane {
  pointer-events: none;
}
.plan-sequence-lane rect {
  fill: color-mix(in srgb, var(--accent) 6%, transparent);
  stroke: color-mix(in srgb, var(--accent) 45%, transparent);
  stroke-width: 1.5;
  stroke-dasharray: 9 5;
}

.plan-arrow { cursor: pointer; }
.plan-arrow:hover { stroke: var(--text-secondary) !important; stroke-width: 2.5; }
.plan-arrow--related-background {
  opacity: 0.18;
  stroke-dasharray: 6 5;
}

.plan-canvas-empty-overlay {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  pointer-events: none;
}

.plan-controls-hint {
  display: flex;
  gap: 16px;
  padding: 6px 16px;
  background: var(--bg-primary);
  border-top: 1px solid var(--bg-tertiary);
  font-size: 11px;
  color: var(--text-dim);
  flex-wrap: wrap;
}
.plan-controls-hint span::before {
  content: '·';
  margin-right: 4px;
  color: var(--border);
}

.plan-inspector {
  display: flex;
  flex-direction: column;
  flex: 0 0 auto;
  max-height: min(42vh, 360px);
  background: var(--bg-secondary);
  border-top: 1px solid var(--bg-hover);
  overflow: hidden;
}

.plan-inspector__header {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--border);
}

.plan-inspector__title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--text-primary);
  font-size: 14px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.plan-inspector__body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-height: 0;
  overflow: auto;
  padding: 10px 12px 12px;
}

.plan-inspector__section {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  gap: 8px;
}

.plan-inspector__section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 700;
}

.plan-node__connector { cursor: crosshair; }
.plan-node__connector:hover { fill: var(--accent); stroke: var(--accent); }

@keyframes plan-shake {
  0%, 100% { transform: translateX(0); }
  20% { transform: translateX(-4px); }
  40% { transform: translateX(4px); }
  60% { transform: translateX(-4px); }
  80% { transform: translateX(2px); }
}
.plan-node--shake {
  animation: plan-shake 0.4s ease;
}

.plan-drag-line { pointer-events: none; }

.plan-node--multiselected rect:first-child {
  stroke: var(--accent);
  stroke-width: 2;
}
.plan-node--drop-target rect:first-child {
  stroke: var(--status-blocked);
  stroke-width: 2.5;
}
.plan-node__unlink {
  cursor: pointer;
}
.plan-node__unlink circle {
  fill: rgba(46, 58, 76, 0.92);
  stroke: var(--info);
  stroke-width: 1.5;
  pointer-events: all;
}
.plan-node__unlink path {
  fill: none;
  stroke: var(--text-secondary);
  stroke-linecap: round;
  stroke-width: 1.4;
  pointer-events: none;
}
.plan-node__unlink:hover circle {
  fill: rgba(58, 75, 102, 0.96);
  stroke: var(--accent);
  stroke-width: 2;
}
.plan-node__unlink:hover path {
  stroke: var(--text-primary);
}
.plan-node__attachment-badge {
  display: inline-flex;
  align-items: center;
  min-height: 16px;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 10px;
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  user-select: none;
}
.plan-node__bottom-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  width: 100%;
  height: 18px;
  min-width: 0;
}
.plan-node__bottom-badges {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  margin-left: auto;
}
.plan-seq-edit-btn {
  cursor: pointer;
}
.plan-seq-edit-btn rect {
  fill: var(--bg-tertiary);
  stroke: var(--text-dim);
  stroke-width: 1;
}
.plan-seq-edit-btn text {
  fill: var(--text-secondary);
  font-size: 12px;
  pointer-events: none;
  user-select: none;
}
.plan-seq-edit-btn:hover rect {
  fill: var(--bg-hover);
  stroke: var(--text-secondary);
}
.plan-seq-edit-btn:hover text {
  fill: var(--text-primary);
}
.plan-sequence-lane--empty rect {
  stroke-dasharray: 6 4;
  stroke: var(--text-dim);
  fill: transparent;
}
.plan-sequence-lane--empty .plan-sequence-lane__placeholder {
  fill: var(--text-dim);
  font-size: 12px;
}
.plan-sequence-lane--drop-target rect {
  stroke: var(--status-coding);
  stroke-width: 2.5;
  fill: color-mix(in srgb, var(--status-coding) 8%, transparent);
}
.plan-sequence-lane__title {
  cursor: pointer;
  font-weight: 600;
  font-size: 13px;
  color: var(--text-primary);
  line-height: 24px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.plan-sequence-lane__title:hover {
  color: var(--accent);
}
.plan-unlinked-label {
  fill: var(--text-dim);
  font-size: 13px;
  font-weight: 600;
  user-select: none;
}
</style>
