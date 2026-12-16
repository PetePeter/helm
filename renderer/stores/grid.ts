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
import {
  cursorAfterHide, cursorAfterPage, moveCursor, ownsPad, type PadDirection, type PadMode,
} from '../grid/grid-pad.js';
import { padFocusedGridId } from '../grid/pad-focus.js';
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
  /** Where the pad's cursor was last put. Read it through `padCursor`, which drops a tile that left the page. */
  const padCursorId = ref<string | null>(null);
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

  // ── Gamepad ───────────────────────────────────────────────────────────────

  /** The cursor tile, when it is on the page now; null until the pad first moves it. */
  const padCursor = computed(() => (padCursorId.value !== null && view.value.tileIds.includes(padCursorId.value) ? padCursorId.value : null));
  /** Focused when a tile holds the keyboard (however it got it): the pad then drives that session. */
  const padMode = computed<PadMode>(() => (ownerId.value === null ? 'cursor' : 'focused'));
  /** This window is the one the pad drives (it has OS focus). Otherwise the cursor stays but greys out. */
  const padActive = computed(() => info.value !== null && ownsPad(padFocusedGridId.value, info.value.id));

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

  /** HUD digit 1..9: toggles the n-th chip in bar order. */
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
    padCursorId.value = id;
    if (maximisedId.value === null) {
      const target = pageOfTile(viewState.value, id);
      if (target !== null) page.value = target;
    }
  }

  function clearOwner(): void {
    ownerId.value = null;
  }

  /** Maximise or restore a tile. A click takes the keyboard with it; the pad (`focus: false`) does not. */
  function toggleMaximise(id: string, options: { focus?: boolean } = {}): void {
    if (!memberIds.value.includes(id) || inMain.value.has(id) || hidden.value.has(id)) return;
    maximisedId.value = maximisedId.value === id ? null : id;
    if (options.focus ?? true) {
      ownerId.value = id;
      padCursorId.value = id;
    }
  }

  // ── Pad actions: what each button does once `grid-pad.ts` has resolved it ──

  function padMove(direction: PadDirection): void {
    padCursorId.value = moveCursor(view.value.tileIds, view.value.cols, padCursor.value, direction);
  }

  /** LB/RB. The cursor keeps its slot on the new page; nothing to page while one tile fills the window. */
  function padPage(delta: 1 | -1): void {
    if (maximisedId.value !== null) return;
    const before = view.value.tileIds;
    const cursor = padCursor.value;
    setPageBy(delta);
    padCursorId.value = cursorAfterPage(before, cursor, view.value.tileIds);
  }

  /** A: the cursor tile takes the keyboard, as a click does. A placeholder is the caller's to take back. */
  function padFocus(): void {
    const id = padCursor.value;
    if (id !== null) focusTile(id);
  }

  /** B: give the keyboard up and leave the cursor on the tile that had it. */
  function padUnfocus(): void {
    const id = ownerId.value;
    if (id === null) return;
    ownerId.value = null;
    padCursorId.value = id;
  }

  /** Y: maximise or restore the cursor tile, leaving the keyboard alone. */
  function padMaximise(): void {
    const id = padCursor.value;
    if (id !== null) toggleMaximise(id, { focus: false });
  }

  /**
   * X: hide the cursor tile. The last shown tile stays, so the pad can never
   * empty the grid (the chips that bring tiles back are mouse and HUD only).
   */
  function padHide(): void {
    const id = padCursor.value;
    if (id === null || inMain.value.has(id) || view.value.visibleIds.length <= 1) return;
    const next = cursorAfterHide(view.value.tileIds, id);
    toggleChipById(id);
    padCursorId.value = next;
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
    padCursor, padMode, padActive,
    setInfo, setSnapshot, setArea,
    toggleChipById, soloChipById, toggleChipAt, showAllChips, hideAllChips,
    setPageBy, setPage, focusTile, clearOwner, toggleMaximise,
    padMove, padPage, padFocus, padUnfocus, padMaximise, padHide,
    zoom, resetZoom, setFont, dismissZoomToast,
    openHud, closeHud, toggleHud,
  };
});
