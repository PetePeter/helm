<script setup lang="ts">
import { nextTick, type Component, type ComponentPublicInstance } from 'vue';
import type { DockSide, PaneId, SplitDirection } from '../../dock-types.js';
import { getPaneDescriptor } from '../../dock-types.js';
import { paneShortcutHint } from '../../dock-shortcuts.js';
import DockPane from './DockPane.vue';
import NewItemPulse from './NewItemPulse.vue';

const props = defineProps<{
  tabs: readonly PaneId[];
  activeTab: PaneId;
  focusedPaneId: PaneId | null;
  focusRequestId?: number;
  paneComponents: Readonly<Record<PaneId, Component>>;
  draggedPaneId?: PaneId | null;
  /** Parent split direction; null when the group is the whole workspace and cannot collapse. */
  collapseAxis?: SplitDirection | null;
  collapsed?: boolean;
}>();

const emit = defineEmits<{
  focus: [paneId: PaneId, focusedItemId?: string];
  activate: [paneId: PaneId];
  close: [paneId: PaneId];
  'drag-start': [paneId: PaneId, event: PointerEvent];
  'dock-edge': [paneId: PaneId, side: DockSide];
  reorder: [paneId: PaneId, index: number];
  'set-collapsed': [paneId: PaneId, collapsed: boolean];
}>();

/** Keyboard equivalents of an outer-edge drag, for users who cannot drag. */
const EDGE_KEYS: Record<string, DockSide> = {
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'top',
  ArrowDown: 'bottom',
};

const tabRefs = new Map<PaneId, HTMLElement>();

function titleFor(paneId: PaneId): string {
  return getPaneDescriptor(paneId)?.title ?? paneId;
}

function iconFor(paneId: PaneId): string {
  return getPaneDescriptor(paneId)?.icon ?? '';
}

function shortcutHintFor(paneId: PaneId): string {
  return paneShortcutHint(paneId);
}

/** Keyboard hints live on the descriptor and surface only as a tooltip. */
function tooltipFor(paneId: PaneId): string {
  const descriptor = getPaneDescriptor(paneId);
  if (!descriptor) return paneId;
  const hint = paneShortcutHint(paneId);
  return hint ? `${descriptor.title} — ${hint}` : descriptor.title;
}

/** Middle-click closes a tab, matching every other tabbed surface. */
function onTabPointerDown(event: PointerEvent, paneId: PaneId): void {
  if (event.button === 1) {
    event.preventDefault();
    emit('close', paneId);
    return;
  }
  emit('drag-start', paneId, event);
}

function setTabRef(paneId: PaneId, element: Element | ComponentPublicInstance | null): void {
  if (element instanceof HTMLElement) tabRefs.set(paneId, element);
  else tabRefs.delete(paneId);
}

function focusTab(paneId: PaneId): void {
  nextTick(() => tabRefs.get(paneId)?.focus());
}

function selectTab(paneId: PaneId): void {
  emit('activate', paneId);
  emit('focus', paneId, `tab:${paneId}`);
}

// Whether the first tap of the current gesture restored a collapsed dock, so its
// second tap does not immediately collapse it again.
let restoredByFirstTap = false;

/**
 * Single tap selects — activation itself restores a collapsed dock; double tap
 * collapses. `detail` counts taps in one gesture — 0 for keyboard, read as single.
 */
function onTabClick(event: MouseEvent, paneId: PaneId): void {
  if (event.detail >= 2) {
    if (props.collapseAxis && event.detail === 2 && !restoredByFirstTap) emit('set-collapsed', paneId, true);
    return;
  }
  restoredByFirstTap = !!props.collapsed;
  selectTab(paneId);
}

function onTabKey(event: KeyboardEvent, paneId: PaneId): void {
  const index = props.tabs.indexOf(paneId);

  // Ctrl+Shift+Arrow docks the pane to a workspace edge and Ctrl+Shift+PageUp/Down
  // reorders it — the keyboard equivalents of the two drag gestures. Checked
  // before plain arrow navigation so the modifier changes the meaning, not the target.
  if (event.ctrlKey && event.shiftKey) {
    const side = EDGE_KEYS[event.key];
    if (side) {
      event.preventDefault();
      emit('dock-edge', paneId, side);
      return;
    }
    if (event.key === 'PageUp' || event.key === 'PageDown') {
      event.preventDefault();
      emit('reorder', paneId, index + (event.key === 'PageDown' ? 1 : -1));
      focusTab(paneId);
      return;
    }
  }

  let nextIndex = -1;
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIndex = (index + 1) % props.tabs.length;
  if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIndex = (index - 1 + props.tabs.length) % props.tabs.length;
  if (event.key === 'Home') nextIndex = 0;
  if (event.key === 'End') nextIndex = props.tabs.length - 1;
  if (nextIndex >= 0) {
    event.preventDefault();
    const next = props.tabs[nextIndex];
    selectTab(next);
    focusTab(next);
    return;
  }
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    selectTab(paneId);
  }
}

function onPaneFocus(paneId: PaneId, focusedItemId?: string): void {
  emit('focus', paneId, focusedItemId);
}
</script>

<template>
  <section
    class="dock-tab-group"
    :class="collapsed && collapseAxis ? ['dock-tab-group--collapsed', `dock-tab-group--collapsed-${collapseAxis}`] : []"
    :data-dock-group-active="activeTab"
  >
    <div class="dock-tabs" role="tablist" data-dock-tabs :aria-label="`${activeTab} tab group`">
      <div v-for="paneId in tabs" :key="paneId" class="dock-tab-entry" :data-dock-tab-id="paneId">
        <button
          :ref="(element) => setTabRef(paneId, element)"
          class="dock-tab"
          :class="{
            'dock-tab--active': paneId === activeTab,
            'dock-tab--focused': paneId === focusedPaneId,
            'dock-tab--dragging': paneId === draggedPaneId,
          }"
          type="button"
          role="tab"
          :id="`dock-tab-${paneId}`"
          :aria-controls="`dock-pane-${paneId}`"
          :aria-selected="paneId === activeTab"
          :tabindex="paneId === activeTab ? 0 : -1"
          :title="tooltipFor(paneId)"
          @pointerdown="onTabPointerDown($event, paneId)"
          @click="onTabClick($event, paneId)"
          @keydown="onTabKey($event, paneId)"
        >
          <span class="dock-tab__icon" aria-hidden="true">{{ iconFor(paneId) }}</span>
          <span class="dock-tab__label">{{ titleFor(paneId) }}</span>
          <kbd v-if="shortcutHintFor(paneId)" class="dock-tab__shortcut jump-key">{{ shortcutHintFor(paneId) }}</kbd>
          <NewItemPulse :pane-id="paneId" />
        </button>
        <button
          class="dock-tab-close"
          type="button"
          :aria-label="`Close ${titleFor(paneId)} pane`"
          @click="emit('close', paneId)"
        >
          ×
        </button>
      </div>
    </div>
    <DockPane
      v-for="paneId in tabs"
      :key="`pane-${paneId}`"
      :pane-id="paneId"
      :active="paneId === activeTab"
      :focused="paneId === focusedPaneId"
      :focus-request-id="focusRequestId ?? 0"
      :component="paneComponents[paneId]"
      @focus="onPaneFocus"
    />
  </section>
</template>

<style scoped>
.dock-tab-group {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex: 1;
  overflow: hidden;
  flex-direction: column;
}
/* Collapsed groups keep their tabs while their pane components hide. */
.dock-tab-group--collapsed .dock-pane { display: none; }
.dock-tab-group--collapsed-horizontal .dock-tabs { flex-direction: column; }
.dock-tab-group--collapsed-horizontal .dock-tab__label,
.dock-tab-group--collapsed-horizontal .dock-tab__shortcut,
.dock-tab-group--collapsed-horizontal .dock-tab-close { display: none; }
.dock-tabs {
  display: flex;
  flex-shrink: 0;
  min-height: 32px;
  overflow-x: auto;
  background: var(--bg-secondary);
  border-bottom: 1px solid var(--border);
}
.dock-tab-entry { display: flex; flex-shrink: 0; align-items: stretch; border-right: 1px solid var(--border); }
.dock-tab {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  color: var(--text-secondary);
  font-size: 12px;
  text-align: left;
  white-space: nowrap;
  border-bottom: 2px solid transparent;
  position: relative;
}
.dock-tab__icon { font-size: 13px; line-height: 1; }
.dock-tab .dock-tab__shortcut { margin-right: 0; }
.dock-tab:hover,
.dock-tab:focus-visible,
.dock-tab--focused { color: var(--text-primary); background: var(--bg-tertiary); }
.dock-tab--active { color: var(--accent); border-bottom-color: var(--accent); }
/* Reveal close only for the hovered, focused, or active tab. */
.dock-tab-close {
  padding: 0 6px;
  color: var(--text-dim);
  font-size: 15px;
  opacity: 0;
  transition: opacity 0.12s;
}
.dock-tab-entry:hover .dock-tab-close,
.dock-tab-entry:focus-within .dock-tab-close,
.dock-tab-entry:has(.dock-tab--active) .dock-tab-close { opacity: 1; }
.dock-tab-close:hover,
.dock-tab-close:focus-visible { color: var(--text-primary); background: var(--bg-tertiary); opacity: 1; }
.dock-tab--dragging { opacity: 0.5; }
</style>
