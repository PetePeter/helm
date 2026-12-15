<script setup lang="ts">
/**
 * GridWindow — the shell of a multi-session grid window.
 *
 * A plain OS window: no dock, no session list, nothing to create. It shows the
 * sessions main moved into it as read-only tiles until focused, with a chip bar
 * to show and hide them, a pager, and the Ctrl-tap shortcut HUD. Which sessions
 * are here, and which are placeholders for ones pulled back to the main window,
 * is main's decision (`GridRegistry`); this window only renders it.
 * See docs/grid-window.md.
 */
import { computed, ref } from 'vue';
import GridChipBar from './GridChipBar.vue';
import GridFooter from './GridFooter.vue';
import GridHud from './GridHud.vue';
import GridTile from './GridTile.vue';
import ContextMenu from '../modals/ContextMenu.vue';
import CloseConfirmModal from '../modals/CloseConfirmModal.vue';
import EscProtectionModal from '../modals/EscProtectionModal.vue';
import { useGridWindow } from '../../composables/useGridWindow.js';
import { provideGridContext } from './grid-context.js';
import {
  closeConfirm, contextMenu, getCloseConfirmCallback, getCloseConfirmCancelCallback,
  setCloseConfirmCallback, setCloseConfirmCancelCallback,
} from '../../stores/modal-bridge.js';
import { deliverBulkText } from '../../paste-handler.js';
import { sessionsClient } from '../../ipc/clients.js';
import { useRuntimeGroups } from '../../composables/useRuntimeGroups.js';
import type { ContextMenuAction } from '../../../src/types/context-menu.js';

const areaRef = ref<HTMLElement | null>(null);
const api = useGridWindow(areaRef);
provideGridContext(api);
const grid = api.grid;

const runtimeGroups = useRuntimeGroups();
runtimeGroups.ensureSubscribed();

const view = computed(() => grid.view);
const clipped = computed(() => view.value.layout.belowMinimum && !view.value.maximisedId);

/**
 * Tiles share the area by `fr` tracks so they stretch to fill it; a window too
 * small for one minimum tile gets a fixed-size track and scrolls instead of
 * squeezing the terminal below what a TUI can draw in.
 */
const areaStyle = computed(() => {
  const { cols, rows, layout } = view.value;
  if (clipped.value) {
    return {
      gridTemplateColumns: `${layout.tileMinWidth}px`,
      gridTemplateRows: `${layout.tileMinHeight}px`,
      overflow: 'auto',
      alignContent: 'start',
    };
  }
  return { gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))` };
});

// ── Terminal context menu: copy and paste work here, session actions go to main ──

const menuSession = computed(() => api.sessionsById.value.get(contextMenu.sourceSessionId));
const menuFlags = computed(() => ({
  locked: !!menuSession.value?.locked,
  frozen: !!menuSession.value?.frozen,
  keepWarm: !!menuSession.value?.keepWarm,
  hooked: !!menuSession.value?.hooked,
}));
const menuGroupName = computed(() => runtimeGroups.groups.value
  .find(group => group.sessionIds.includes(contextMenu.sourceSessionId))?.name ?? null);

function onTileContextMenu(event: MouseEvent, sessionId: string): void {
  const selection = api.selectionOf(sessionId);
  contextMenu.selectedText = selection.text;
  contextMenu.hasSelection = selection.has;
  contextMenu.sourceSessionId = sessionId;
  contextMenu.mode = 'terminal';
  contextMenu.position = { x: event.clientX, y: event.clientY };
  contextMenu.visible = true;
}

async function onContextMenuAction(action: ContextMenuAction): Promise<void> {
  contextMenu.visible = false;
  if (action.id === 'copy') {
    if (action.selectedText) void navigator.clipboard.writeText(action.selectedText);
    return;
  }
  if (action.id === 'paste') {
    const text = await navigator.clipboard.readText();
    if (text && action.targetSessionId) void deliverBulkText(action.targetSessionId, text);
    return;
  }
  const result = await sessionsClient.sessionDispatchContextMenuAction(action);
  if (!result?.success) console.error('[Grid] Failed to dispatch context-menu action to main window:', result?.error);
}

// ── Close-session confirmation: the same bridge state the main window renders ──

function onCancelClose(): void {
  closeConfirm.visible = false;
  closeConfirm.mode = 'session';
  getCloseConfirmCancelCallback()?.();
  setCloseConfirmCallback(null);
  setCloseConfirmCancelCallback(null);
}

function onConfirmClose(): void {
  closeConfirm.visible = false;
  const confirm = getCloseConfirmCallback();
  confirm?.(closeConfirm.sessionId);
  closeConfirm.mode = 'session';
  setCloseConfirmCallback(null);
  setCloseConfirmCancelCallback(null);
}
</script>

<template>
  <div class="grid-window" :class="{ 'grid-window--narrow': grid.area.width < 900 }">
    <GridChipBar />

    <div ref="areaRef" class="grid-area" :style="areaStyle">
      <GridTile
        v-for="(id, index) in view.tileIds"
        :key="id"
        :session-id="id"
        :letter="api.tileLetter(index)"
        @contextmenu="onTileContextMenu"
      />
    </div>

    <GridFooter />
    <GridHud v-if="grid.hudOpen" />

    <div v-if="grid.zoomToast" class="grid-ztoast">
      <b>Zoom {{ grid.zoomToast.font }}px · {{ Math.round((grid.zoomToast.font / 14) * 100) }}%</b>
      <span>{{ grid.zoomToast.cols }} × {{ grid.zoomToast.rows }} = {{ grid.zoomToast.perPage }} per page</span>
      <i>was {{ grid.zoomToast.fromCols }} × {{ grid.zoomToast.fromRows }} = {{ grid.zoomToast.fromPerPage }} at {{ grid.zoomToast.fromFont }}px</i>
    </div>

    <ContextMenu
      v-model:visible="contextMenu.visible"
      :has-selection="contextMenu.hasSelection"
      :target-session-id="contextMenu.sourceSessionId || null"
      :selected-text="contextMenu.selectedText"
      :position="contextMenu.position"
      :is-in-grid="true"
      :no-spawn="true"
      :current-group-name="menuGroupName"
      :mode="contextMenu.mode"
      :session-flags="menuFlags"
      @action="onContextMenuAction"
      @cancel="contextMenu.visible = false"
    />
    <CloseConfirmModal
      v-model:visible="closeConfirm.visible"
      :session-name="closeConfirm.sessionName"
      :count="closeConfirm.count"
      :mode="closeConfirm.mode"
      @confirm="onConfirmClose"
      @cancel="onCancelClose"
    />
    <EscProtectionModal />
  </div>
</template>

<style scoped>
.grid-window {
  position: relative; width: 100vw; height: 100vh; display: flex; flex-direction: column;
  background: var(--bg-primary); color: var(--text-primary); font-size: 12px; user-select: none; overflow: hidden;
}
.grid-area { flex: 1; min-height: 0; padding: 8px; display: grid; gap: 8px; overflow: hidden; }
.grid-area::-webkit-scrollbar { width: 10px; height: 10px; }
.grid-area::-webkit-scrollbar-thumb { background: #444; border-radius: 5px; }
.grid-window--narrow :deep(.grid-hint) { display: none; }

.grid-ztoast {
  position: absolute; left: 50%; top: 52px; transform: translateX(-50%); z-index: 40; display: flex; gap: 16px; align-items: baseline;
  padding: 10px 18px; border: 1px solid color-mix(in srgb, var(--accent) 55%, var(--border)); border-radius: 10px;
  background: rgba(17, 17, 17, 0.97); box-shadow: var(--shadow-lg); font-size: 15px; white-space: nowrap; pointer-events: none;
}
.grid-ztoast b { color: var(--accent); }
.grid-ztoast span { font-weight: 600; }
.grid-ztoast i { font-style: normal; color: var(--text-secondary); font-size: 12px; }
</style>
