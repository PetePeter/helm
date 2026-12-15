/**
 * Open the ticked session rows in a NEW grid window. One implementation for the
 * selection bar's button and the Shift+Enter key.
 */

import { computed } from 'vue';
import { useSessionSelectionStore } from '../stores/session-selection.js';
import { sessionsState } from '../stores/sessions-screen.js';
import { gridClient } from '../ipc/clients.js';
import { useToast } from './useToast.js';

export function useOpenGrid() {
  const selection = useSessionSelectionStore();
  const { addToast } = useToast();

  /** The selection in list display order: that order is the grid's tile order. */
  const orderedSelection = computed(() => selection.ordered(
    sessionsState.navList.filter(item => item.type === 'session-card').map(item => item.id),
  ));
  /** A one-session grid is a context-menu action ("Move to new grid"), not a selection. */
  const canOpenGrid = computed(() => orderedSelection.value.length >= 2);

  async function openGrid(): Promise<boolean> {
    if (!canOpenGrid.value) return false;
    const result = await gridClient.gridOpen(orderedSelection.value);
    if (result?.success) {
      selection.clear();
      return true;
    }
    addToast({ message: `Could not open the grid: ${result?.error ?? 'unknown error'}`, type: 'error' });
    return false;
  }

  return { orderedSelection, canOpenGrid, openGrid };
}
