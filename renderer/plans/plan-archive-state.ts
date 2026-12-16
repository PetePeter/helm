/**
 * Archive view state: the read-only list of archived plans, sequences and
 * contexts for the planner's directory, its search, selection and the one
 * expanded row. Gamepad and keyboard share the same handlers.
 */
import { computed, reactive } from 'vue';
import { filterArchive, type ArchiveRow } from '../../src/session/archive-list.js';
import { plansClient } from '../ipc/clients.js';

export const archiveState = reactive({
  dirPath: '',
  rows: [] as ArchiveRow[],
  query: '',
  selectedId: null as string | null,
  expandedId: null as string | null,
  loading: false,
  error: '',
});

export const visibleArchiveRows = computed(() => filterArchive(archiveState.rows, archiveState.query));

export async function loadArchive(dirPath: string): Promise<void> {
  if (archiveState.dirPath !== dirPath) {
    archiveState.selectedId = null;
    archiveState.expandedId = null;
  }
  archiveState.dirPath = dirPath;
  archiveState.loading = true;
  try {
    archiveState.rows = await plansClient.planArchiveList(dirPath);
    archiveState.error = '';
  } catch (err) {
    console.error('[PlanArchive] Load failed:', err);
    archiveState.error = 'Could not load the archive';
  } finally {
    archiveState.loading = false;
  }
}

export function setArchiveQuery(query: string): void {
  archiveState.query = query;
}

/** Up/down walks the visible rows; returns true when the archive consumed it. */
export function moveArchiveSelection(dir: 'up' | 'down' | 'left' | 'right'): boolean {
  if (dir !== 'up' && dir !== 'down') return true;
  const rows = visibleArchiveRows.value;
  if (rows.length === 0) return true;
  const index = rows.findIndex((row) => row.id === archiveState.selectedId);
  const next = index < 0 ? 0 : Math.min(rows.length - 1, Math.max(0, index + (dir === 'down' ? 1 : -1)));
  archiveState.selectedId = rows[next].id;
  return true;
}

/** Select a row and toggle its read-only body (click, A, Enter). */
export function toggleArchiveRow(id?: string): void {
  const target = id ?? archiveState.selectedId ?? visibleArchiveRows.value[0]?.id ?? null;
  if (!target) return;
  archiveState.selectedId = target;
  archiveState.expandedId = archiveState.expandedId === target ? null : target;
}

/** B collapses an expanded row; returns false when there is nothing to collapse. */
export function collapseArchiveRow(): boolean {
  if (!archiveState.expandedId) return false;
  archiveState.expandedId = null;
  return true;
}
