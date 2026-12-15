/**
 * Session selection — which rows of the main session list are ticked for
 * "Open grid". Separate from the active session: selecting never switches the
 * terminal, and the active row can be selected or not.
 */

import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { selectionRange } from '../utils/selection-range.js';

export const useSessionSelectionStore = defineStore('session-selection', () => {
  const selected = ref<ReadonlySet<string>>(new Set());
  /** The last row toggled; Shift+click extends from here. */
  const anchor = ref<string | null>(null);

  const count = computed(() => selected.value.size);
  /** Select mode: once anything is ticked every row shows its checkbox. */
  const selecting = computed(() => selected.value.size > 0);

  function isSelected(id: string): boolean {
    return selected.value.has(id);
  }

  /** Ctrl+click or the checkbox. */
  function toggle(id: string): void {
    const next = new Set(selected.value);
    if (!next.delete(id)) next.add(id);
    selected.value = next;
    anchor.value = id;
  }

  /** Shift+click: add the rows from the anchor to `id`. */
  function extendTo(id: string, orderedIds: readonly string[]): void {
    const next = new Set(selected.value);
    for (const rowId of selectionRange(orderedIds, anchor.value, id)) next.add(rowId);
    selected.value = next;
    anchor.value = id;
  }

  function clear(): void {
    selected.value = new Set();
    anchor.value = null;
  }

  /** Drop rows that no longer exist (closed sessions) so a stale id never opens a grid. */
  function prune(existingIds: ReadonlySet<string>): void {
    if (![...selected.value].some(id => !existingIds.has(id))) return;
    selected.value = new Set([...selected.value].filter(id => existingIds.has(id)));
    if (anchor.value !== null && !existingIds.has(anchor.value)) anchor.value = null;
  }

  /** The selection in list display order, which is the tile order of the grid it opens. */
  function ordered(orderedIds: readonly string[]): string[] {
    return orderedIds.filter(id => selected.value.has(id));
  }

  return { selected, anchor, count, selecting, isSelected, toggle, extendTo, clear, prune, ordered };
});
