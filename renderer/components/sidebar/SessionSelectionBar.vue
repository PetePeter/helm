<script setup lang="ts">
/**
 * SessionSelectionBar — the bar under the session list while rows are ticked.
 *
 * "Open grid" moves the selected sessions into a NEW grid window (never into an
 * existing one); with one row ticked it offers plain "Open" instead and keeps
 * Open grid disabled, since a one-tile grid is a menu action ("Move to new grid").
 * Active and selected are independent: ticking rows never switches the terminal.
 * Key hints show only while the list has the keyboard: the selection keys never
 * act from a terminal, where Esc belongs to the CLI.
 */
import { computed } from 'vue';
import { useSessionSelectionStore } from '../../stores/session-selection.js';
import { state } from '../../state.js';
import { useNavigationStore } from '../../stores/navigation.js';
import { useOpenGrid } from '../../composables/useOpenGrid.js';

defineProps<{ /** The session list has the keyboard, so Esc/Enter/Shift+Enter act here. */ keysLive?: boolean }>();

const selection = useSessionSelectionStore();
const navStore = useNavigationStore();
const { orderedSelection, canOpenGrid, openGrid } = useOpenGrid();

/** "2 in Grid 1": ticked rows already in a grid move out of it when the new one opens. */
const note = computed(() => {
  const counts = new Map<number, number>();
  for (const id of orderedSelection.value) {
    const gridNumber = state.gridNumbers.get(id);
    if (gridNumber !== undefined) counts.set(gridNumber, (counts.get(gridNumber) ?? 0) + 1);
  }
  return [...counts].map(([grid, n]) => `${n} in Grid ${grid}`).join(' · ');
});

async function openSingle(): Promise<void> {
  const [only] = orderedSelection.value;
  if (!only) return;
  selection.clear();
  await navStore.navigateToSession(only);
}
</script>

<template>
  <div v-if="selection.selecting" class="selection-bar" role="region" aria-label="Selected sessions">
    <span class="selection-bar__count">{{ orderedSelection.length }}</span>
    <b>selected</b>
    <span v-if="note" class="selection-bar__note">{{ note }}</span>
    <span class="selection-bar__spacer" />
    <button v-if="!canOpenGrid" type="button" class="selection-bar__btn selection-bar__btn--primary" @click="openSingle">
      Open <kbd v-if="keysLive">Enter</kbd>
    </button>
    <button
      type="button"
      class="selection-bar__btn"
      :class="{ 'selection-bar__btn--primary': canOpenGrid }"
      :disabled="!canOpenGrid"
      :title="canOpenGrid ? 'Open the selected sessions in a new grid window' : 'Select 2 or more'"
      @click="openGrid"
    >
      <svg viewBox="0 0 12 12" aria-hidden="true"><rect x="1.5" y="1.5" width="3.6" height="3.6" rx=".6" /><rect x="6.9" y="1.5" width="3.6" height="3.6" rx=".6" /><rect x="1.5" y="6.9" width="3.6" height="3.6" rx=".6" /><rect x="6.9" y="6.9" width="3.6" height="3.6" rx=".6" /></svg>
      Open grid <kbd v-if="keysLive && canOpenGrid">Shift+Enter</kbd>
    </button>
    <button type="button" class="selection-bar__btn" @click="selection.clear()">Clear <kbd v-if="keysLive">Esc</kbd></button>
  </div>
</template>

<style scoped>
.selection-bar {
  margin: 0 6px 6px; padding: 6px 8px; display: flex; align-items: center; gap: 8px; flex: none;
  border: 1px solid var(--accent); border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--accent) 12%, var(--bg-secondary)); box-shadow: var(--shadow-lg); font-size: 12px;
}
.selection-bar__count {
  min-width: 20px; height: 20px; padding: 0 6px; border-radius: 10px; background: var(--accent); color: var(--accent-contrast);
  font-weight: 700; font-size: 12px; display: inline-grid; place-items: center;
}
.selection-bar__note { font-size: 12px; color: var(--text-secondary); white-space: nowrap; }
.selection-bar__spacer { flex: 1; }
.selection-bar__btn {
  display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: var(--radius-sm); cursor: pointer;
  font: inherit; font-size: 12px; font-weight: 500; background: var(--bg-tertiary); color: var(--text-primary);
  border: 1px solid transparent; white-space: nowrap;
}
.selection-bar__btn--primary { background: var(--accent); color: var(--accent-contrast); }
.selection-bar__btn:disabled { opacity: 0.5; cursor: default; }
.selection-bar__btn svg { width: 12px; height: 12px; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linejoin: round; }
.selection-bar__btn kbd {
  font: 600 10px var(--font-mono); padding: 0 4px; border-radius: 4px; border: 1px solid #444; border-bottom-width: 2px;
  background: var(--bg-primary); color: var(--text-primary);
}
.selection-bar__btn--primary kbd { background: rgba(0, 0, 0, 0.25); border-color: rgba(0, 0, 0, 0.35); color: inherit; }
</style>
