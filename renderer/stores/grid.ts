/**
 * Grid store — the reactive mirror of one grid window.
 *
 * The rules live in `grid/grid-model.ts` and the main process's `GridRegistry`;
 * this holds the window's own view state (hidden chips, page, zoom, who has the
 * keyboard) and the last placement snapshot, and applies those rules to it.
 * It makes no IPC calls: `useGridWindow` owns the wiring.
 */

import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import {
  deriveGridView, hideAll, pageBy, pageOfTile, showAll, soloChip, toggleChip, toggleChipByIndex, zoomBy,
  type GridViewState,
} from '../grid/grid-model.js';
import { DEFAULT_GRID_FONT } from '../grid/grid-layout.js';
import { EMPTY_GRID_SNAPSHOT, type GridInfo, type GridSnapshot, type GridWindowInfo } from '../../src/types/grid.js';

export interface ZoomToast {
  font: number;
  perPage: number;
  cols: number;
  rows: number;
  fromFont: number;
  fromPerPage: number;
  fromCols: number;
  fromRows: number;
}

function pickShape(view: { layout: { perPage: number; cols: number; rows: number } }) {
  return { perPage: view.layout.perPage, cols: view.layout.cols, rows: view.layout.rows };
}

export const useGridStore = defineStore('grid', () => {
  const info = ref<GridWindowInfo | null>(null);
  const snapshot = ref<GridSnapshot>(EMPTY_GRID_SNAPSHOT);
  const hidden = ref<ReadonlySet<string>>(new Set());
  const page = ref(0);
  const maximisedId = ref<string | null>(null);
  /** The one tile whose xterm takes the keyboard. None when the grid opens. */
  const ownerId = ref<string | null>(null);
  const font = ref(DEFAULT_GRID_FONT);
  const area = ref({ width: 0, height: 0 });
  const hudOpen = ref(false);
  const zoomToast = ref<ZoomToast | null>(null);

  /** This window's own grid out of the whole snapshot; null once it was removed. */
  const grid = computed<GridInfo | null>(
    () => snapshot.value.grids.find(candidate => candidate.id === info.value?.id) ?? null,
  );
  const memberIds = computed(() => grid.value?.sessionIds ?? []);
  const inMain = computed(() => new Set(grid.value?.inMain ?? []));
  /** Members whose terminal this window holds right now. */
  const placedIds = computed(() => memberIds.value.filter(id => !inMain.value.has(id)));

  const viewState = computed<GridViewState>(() => ({
    memberIds: memberIds.value,
    inMain: inMain.value,
    hidden: hidden.value,
    page: page.value,
    maximisedId: maximisedId.value,
    font: font.value,
    areaWidth: area.value.width,
    areaHeight: area.value.height,
  }));
  const view = computed(() => deriveGridView(viewState.value));

  function setInfo(next: GridWindowInfo): void {
    info.value = next;
    if (next.font !== null) font.value = next.font;
  }

  /** Apply a placement snapshot, dropping view state that points at tiles that left. */
  function setSnapshot(next: GridSnapshot): void {
    snapshot.value = next;
    const members = new Set(grid.value?.sessionIds ?? []);
    if (hidden.value.size > 0) hidden.value = new Set([...hidden.value].filter(id => members.has(id)));
    // A tile whose session went back to main has no terminal here, so it can neither
    // hold the keyboard nor stay maximised (its xterm is gone and would never be
    // re-focused when it returns).
    const away = new Set(grid.value?.inMain ?? []);
    const gone = (id: string | null): boolean => id !== null && (!members.has(id) || away.has(id));
    if (gone(ownerId.value)) ownerId.value = null;
    if (gone(maximisedId.value)) maximisedId.value = null;
    clampPage();
  }

  function clampPage(): void {
    page.value = view.value.page;
  }

  function setArea(width: number, height: number): void {
    area.value = { width, height };
    clampPage();
  }

  function toggleChipById(id: string): void {
    hidden.value = toggleChip(viewState.value, id);
    afterVisibilityChange();
  }

  function soloChipById(id: string): void {
    hidden.value = soloChip(viewState.value, id);
    afterVisibilityChange();
  }

  /** Chip key 1..9 (Ctrl+n or the HUD): toggles the n-th chip in bar order. */
  function toggleChipAt(index: number): void {
    hidden.value = toggleChipByIndex(viewState.value, index);
    afterVisibilityChange();
  }

  function showAllChips(): void {
    hidden.value = showAll();
    afterVisibilityChange();
  }

  function hideAllChips(): void {
    hidden.value = hideAll(viewState.value);
    ownerId.value = null;
    afterVisibilityChange();
  }

  function afterVisibilityChange(): void {
    if (maximisedId.value !== null && hidden.value.has(maximisedId.value)) maximisedId.value = null;
    if (ownerId.value !== null && hidden.value.has(ownerId.value)) ownerId.value = null;
    clampPage();
  }

  function setPageBy(delta: number): void {
    page.value = pageBy(viewState.value, delta);
  }

  function setPage(next: number): void {
    page.value = next;
    clampPage();
  }

  /** Give a tile the keyboard, flipping to its page when it is not on this one. */
  function focusTile(id: string): void {
    if (!memberIds.value.includes(id) || inMain.value.has(id) || hidden.value.has(id)) return;
    ownerId.value = id;
    if (maximisedId.value === null) {
      const target = pageOfTile(viewState.value, id);
      if (target !== null) page.value = target;
    }
  }

  function clearOwner(): void {
    ownerId.value = null;
  }

  function toggleMaximise(id: string): void {
    if (!memberIds.value.includes(id) || inMain.value.has(id) || hidden.value.has(id)) return;
    maximisedId.value = maximisedId.value === id ? null : id;
    ownerId.value = id;
  }

  /** Zoom by `delta` px (negative = out). Returns the new font, or null when already at a limit. */
  function zoom(delta: number): number | null {
    return setFont(zoomBy(viewState.value, delta));
  }

  function resetZoom(): number | null {
    return setFont(DEFAULT_GRID_FONT);
  }

  function setFont(next: number): number | null {
    const before = viewState.value;
    if (next === before.font) return null;
    // A burst of zoom steps reports against where the burst started, not the last step.
    const prior = zoomToast.value;
    const from = prior
      ? { font: prior.fromFont, perPage: prior.fromPerPage, cols: prior.fromCols, rows: prior.fromRows }
      : { font: before.font, ...pickShape(deriveGridView(before)) };
    font.value = next;
    const to = view.value;
    zoomToast.value = {
      font: next,
      perPage: to.layout.perPage, cols: to.layout.cols, rows: to.layout.rows,
      fromFont: from.font, fromPerPage: from.perPage, fromCols: from.cols, fromRows: from.rows,
    };
    clampPage();
    return next;
  }

  function dismissZoomToast(): void {
    zoomToast.value = null;
  }

  function openHud(): void { hudOpen.value = true; }
  function closeHud(): void { hudOpen.value = false; }
  function toggleHud(): void { hudOpen.value = !hudOpen.value; }

  return {
    info, snapshot, hidden, page, maximisedId, ownerId, font, area, hudOpen, zoomToast,
    grid, memberIds, inMain, placedIds, view,
    setInfo, setSnapshot, setArea,
    toggleChipById, soloChipById, toggleChipAt, showAllChips, hideAllChips,
    setPageBy, setPage, focusTile, clearOwner, toggleMaximise,
    zoom, resetZoom, setFont, dismissZoomToast,
    openHud, closeHud, toggleHud,
  };
});
