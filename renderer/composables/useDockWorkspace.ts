/**
 * Dock workspace composable — the reactive contract over the pure layout tree.
 *
 * Deliberately thin: all layout logic lives in `dock-layout.ts` so it stays
 * testable without Vue. This layer owns only reactivity, focus identity, and the
 * "reject a bad layout, fall back to Classic" rule. Renderer components,
 * persistence IPC, drag/drop, and terminal adoption arrive in later plans.
 */

import { computed, readonly, ref, type ComputedRef, type Ref } from 'vue';
import {
  closePane,
  activeTabs,
  applyActiveTabs,
  canReorderTab,
  createDefaultLayout,
  ensurePane as ensurePaneInLayout,
  forgetPane as forgetPaneInLayout,
  dockPaneToEdge,
  findPaneGroup,
  listFocusablePanes,
  listPanes,
  movePane,
  pruneUnregisteredPanes as prunePanesInLayout,
  reorderTab,
  restorePane,
  resetLayout,
  resizeSplit,
  setActiveTab,
  setDockMode,
  setGroupCollapsed,
  validateLayout,
} from '../dock-layout';
import {
  loadDockLayout,
  readLegacyDockPreferences,
  serializeDockWorkspace,
  type DockLoadResult,
  type DockStorage,
  type PersistedDockWorkspace,
} from '../dock-persistence';
import {
  dockPaneRegistry,
  getPaneDescriptor,
  listDockPanes,
  PANE_TERMINAL,
  type DockMode,
  type DockSide,
  type DockWorkspaceLayout,
  type DockNodePath,
  type DropTarget,
  type PaneId,
} from '../dock-types';
import { paneRegistryRevision } from '../dock-registry-state';

export interface DockWorkspace {
  layout: ComputedRef<DockWorkspaceLayout>;
  /** Deterministic left-to-right, top-to-bottom order of every open pane. */
  paneOrder: Ref<PaneId[]>;
  /** Pinned-pane order used by gamepad focus cycling; autohide/hidden docks are omitted. */
  focusablePaneOrder: Ref<PaneId[]>;
  closedPanes: Ref<PaneId[]>;
  /** Autohide docks the user has opened; they render and take focus like pinned ones. */
  revealedPanes: Ref<PaneId[]>;
  focusedPaneId: Ref<PaneId | null>;
  /** Incremented for every focus request, including reactivating the focused pane. */
  focusRequestId: Ref<number>;
  isVisible: (paneId: PaneId) => boolean;
  /** Open an autohide/hidden dock and give it focus. */
  reveal: (paneId: PaneId) => void;
  /** Collapse a revealed dock back to its edge rail. */
  unreveal: (paneId: PaneId) => void;
  focusPane: (paneId: PaneId, focusedItemId?: string) => void;
  getFocusedItemId: (paneId: PaneId) => string | null;
  setFocusedItemId: (paneId: PaneId, itemId: string | null) => void;
  /** Cycle focus through panes in pinned docks. */
  cycleFocus: (direction: 1 | -1) => void;
  move: (paneId: PaneId, target: DropTarget) => void;
  /** Dock a pane against an outer workspace edge; the rest of the tree moves aside. */
  dockToEdge: (paneId: PaneId, side: DockSide) => void;
  reorder: (paneId: PaneId, index: number) => void;
  activate: (paneId: PaneId) => void;
  /** Show a session's remembered tabs, or its default pane when it has none. */
  switchSessionTabs: (sessionId: string | null) => void;
  /** Remove snapshots only for IDs observed before and now absent from the session list. */
  pruneSessionTabs: (previousSessionIds: readonly string[], currentSessionIds: readonly string[]) => void;
  setMode: (paneId: PaneId, mode: DockMode) => void;
  /** Collapse the pane's tab group along its parent split, or restore it. */
  setCollapsed: (paneId: PaneId, collapsed: boolean) => void;
  /** Whether the pane's tab group is collapsed. */
  isCollapsed: (paneId: PaneId) => boolean;
  close: (paneId: PaneId) => void;
  ensurePane: (paneId: PaneId) => void;
  forgetPane: (paneId: PaneId) => void;
  pruneUnregisteredPanes: () => void;
  restore: (paneId: PaneId, target?: DropTarget) => void;
  reset: () => void;
  resize: (path: DockNodePath, sizes: number[]) => void;
  /** Adopt an untrusted layout; falls back to Classic and returns false if invalid. */
  load: (raw: unknown) => boolean;
  /** Load from app-data and migrate legacy browser storage on first launch. */
  loadPersisted: () => Promise<DockLoadResult>;
  /** True when the pane is present in the tree (regardless of active tab/hidden dock). */
  isOpen: (paneId: PaneId) => boolean;
}

export interface DockWorkspacePersistence {
  load: () => Promise<unknown> | unknown;
  save: (workspace: PersistedDockWorkspace) => Promise<unknown> | unknown;
  /** Optional injected storage makes migration deterministic in tests. */
  legacyStorage?: DockStorage;
  /** Optional viewport width used to convert legacy pixel widths to ratios. */
  viewportWidth?: () => number;
}

export interface DockWorkspaceOptions {
  persistence?: DockWorkspacePersistence;
  /** The pane a session opens on until the user picks one for it. Default: Terminal. */
  defaultPaneFor?: (sessionId: string) => PaneId;
}

export function useDockWorkspace(initial?: DockWorkspaceLayout, options: DockWorkspaceOptions = {}): DockWorkspace {
  const layoutState = ref<DockWorkspaceLayout>(createDefaultLayout());
  const sessionTabsState = ref<Record<string, PaneId[]>>({});
  if (initial) {
    try {
      layoutState.value = validateLayout(initial);
    } catch {
      // A typed value can still originate from persisted or IPC data. Classic
      // remains the safe initial state when it does not satisfy the schema.
    }
  }
  // readonly() is a runtime guard against consumers mutating the tree; the
  // public type stays the plain layout so pure dock ops accept it unchanged.
  const layout = computed(() => readonly(layoutState.value) as DockWorkspaceLayout);
  const focusedPaneId = ref<PaneId | null>(PANE_TERMINAL);
  const focusRequestId = ref(0);
  const focusedItemIds = ref<Partial<Record<PaneId, string>>>({});
  let persistedLoaded = false;
  /** The session whose tabs are on screen; the user's tab choices are recorded against it. */
  let currentSessionId: string | null = null;
  // Reveal is session state, not layout: an opened autohide dock re-collapses on
  // the next launch, so it is deliberately outside the persisted tree.
  const revealedPanes = ref<PaneId[]>([]);

  const paneOrder = computed(() => {
    void paneRegistryRevision.value;
    const registered = new Set(dockPaneRegistry.list().map(pane => pane.id));
    return listPanes(layoutState.value.root).filter(id => registered.has(id));
  });
  const focusablePaneOrder = computed(() => {
    void paneRegistryRevision.value;
    const registered = new Set(dockPaneRegistry.list().map(pane => pane.id));
    return listFocusablePanes(layoutState.value.root, revealedPanes.value).filter(id => registered.has(id));
  });
  const closedPanes = computed(() => [...layoutState.value.closed]);
  let persistQueue: Promise<unknown> = Promise.resolve();

  /** A pane is visible when it is the active tab of a group in an uncollapsed dock. */
  function isVisible(paneId: PaneId): boolean {
    return focusablePaneOrder.value.includes(paneId)
      && findPaneGroup(layoutState.value.root, paneId)?.activeTab === paneId;
  }

  /** Apply a pure op, keeping focus on a pane that still participates in cycling. */
  function persist(next: DockWorkspaceLayout): void {
    const save = options.persistence?.save;
    if (!save) return;
    const detached = serializeDockWorkspace(next, sessionTabsState.value);
    persistQueue = persistQueue
      .catch(() => undefined)
      .then(() => save(detached))
      .catch(() => undefined);
  }

  function apply(next: DockWorkspaceLayout, shouldPersist = true): void {
    layoutState.value = next;
    // A pane that left the tree (or slipped behind a collapsed rail) must hand
    // focus back rather than strand gamepad input on something unreachable.
    revealedPanes.value = revealedPanes.value.filter(paneId => !!findPaneGroup(next.root, paneId));
    const focusable = listFocusablePanes(next.root, revealedPanes.value);
    if (focusedPaneId.value === null || !focusable.includes(focusedPaneId.value)) {
      focusedPaneId.value = focusable[0] ?? null;
    }
    if (shouldPersist) persist(next);
  }

  /** Apply a change the user made: the tabs now showing become the session's own. */
  function applyChoice(next: DockWorkspaceLayout): void {
    if (currentSessionId) rememberSessionTabs(currentSessionId, next);
    apply(next);
  }

  /** Apply a change nobody picked (a pane registering): every group keeps the tab it shows. */
  function applyKeepingTabs(next: DockWorkspaceLayout): void {
    apply(applyActiveTabs(next, activeTabs(layoutState.value)));
  }

  function rememberSessionTabs(sessionId: string, source: DockWorkspaceLayout): void {
    sessionTabsState.value = { ...sessionTabsState.value, [sessionId]: activeTabs(source) };
  }

  /**
   * Show the session's own tabs. Only reads the memory: a session the user has
   * never set opens on its default pane, and passing through it records nothing.
   */
  function switchSessionTabs(sessionId: string | null): void {
    if (!persistedLoaded || sessionId === currentSessionId) return;
    currentSessionId = sessionId;
    if (!sessionId) return;

    const current = layoutState.value;
    const next = applyActiveTabs(current,
      sessionTabsState.value[sessionId] ?? [options.defaultPaneFor?.(sessionId) ?? PANE_TERMINAL]);
    if (next === current) return;

    // Focus follows the tab that replaced the focused one, never a hidden pane.
    const focused = focusedPaneId.value;
    const wasShowing = focused !== null && isVisible(focused);
    apply(next);
    if (focused && wasShowing && !isVisible(focused)) {
      focusedPaneId.value = findPaneGroup(next.root, focused)?.activeTab ?? focused;
      focusRequestId.value++;
    }
  }

  function pruneSessionTabs(previousSessionIds: readonly string[], currentSessionIds: readonly string[]): void {
    if (!persistedLoaded) return;
    const current = new Set(currentSessionIds);
    const removed = new Set(previousSessionIds.filter(id => !current.has(id)));
    if (!removed.size) return;
    if (currentSessionId && removed.has(currentSessionId)) currentSessionId = null;

    const sessionTabs = { ...sessionTabsState.value };
    let changed = false;
    for (const sessionId of removed) {
      if (!Object.prototype.hasOwnProperty.call(sessionTabs, sessionId)) continue;
      delete sessionTabs[sessionId];
      changed = true;
    }
    if (!changed) return;

    sessionTabsState.value = sessionTabs;
    persist(layoutState.value);
  }

  function reveal(paneId: PaneId): void {
    if (!findPaneGroup(layoutState.value.root, paneId)) return;
    if (!revealedPanes.value.includes(paneId)) revealedPanes.value = [...revealedPanes.value, paneId];
    focusPane(paneId);
  }

  function unreveal(paneId: PaneId): void {
    revealedPanes.value = revealedPanes.value.filter(id => id !== paneId);
    if (focusedPaneId.value === null || !focusablePaneOrder.value.includes(focusedPaneId.value)) {
      focusedPaneId.value = focusablePaneOrder.value[0] ?? null;
    }
  }

  function getFocusedItemId(paneId: PaneId): string | null {
    return focusedItemIds.value[paneId] ?? null;
  }

  function setFocusedItemId(paneId: PaneId, itemId: string | null): void {
    if (!findPaneGroup(layoutState.value.root, paneId)) return;
    if (itemId === null) {
      delete focusedItemIds.value[paneId];
    } else {
      focusedItemIds.value[paneId] = itemId;
    }
  }

  /** Explicitly opening a pane (tap, shortcut, view routing) restores its collapsed group. */
  function activate(paneId: PaneId): void {
    const group = findPaneGroup(layoutState.value.root, paneId);
    // Already showing: DOM focus lands here constantly and is not a choice.
    if (group?.activeTab === paneId && !group.collapsed) return;
    applyChoice(setGroupCollapsed(setActiveTab(layoutState.value, paneId), paneId, false));
  }

  function focusPane(paneId: PaneId, focusedItemId?: string): void {
    if (!findPaneGroup(layoutState.value.root, paneId)) return;
    activate(paneId);
    if (focusablePaneOrder.value.includes(paneId)) {
      focusedPaneId.value = paneId;
      focusRequestId.value++;
      if (focusedItemId !== undefined) setFocusedItemId(paneId, focusedItemId);
    }
  }

  function cycleFocus(direction: 1 | -1): void {
    const order = focusablePaneOrder.value;
    if (order.length <= 1) return;
    const current = focusedPaneId.value === null ? -1 : order.indexOf(focusedPaneId.value);
    const start = current === -1 ? 0 : current;
    focusPane(order[(start + direction + order.length) % order.length]);
  }

  async function loadPersisted(): Promise<DockLoadResult> {
    const persistence = options.persistence;
    let raw: unknown;
    if (persistence) {
      try {
        raw = await persistence.load();
      } catch {
        // Treat an unavailable config bridge like a first launch. The default
        // remains usable and the save below is harmless when the bridge returns.
        raw = undefined;
      }
    }
    const result = loadDockLayout(raw, {
      legacy: readLegacyDockPreferences(persistence?.legacyStorage),
      viewportWidth: persistence?.viewportWidth?.(),
    });
    sessionTabsState.value = result.sessionTabs;
    apply(result.layout, false);
    persistedLoaded = true;
    if (result.source !== 'persisted') persist(result.layout);
    return result;
  }

  return {
    layout,
    paneOrder,
    focusablePaneOrder,
    closedPanes,
    revealedPanes,
    focusedPaneId,
    focusRequestId,
    isVisible,
    reveal,
    unreveal,
    focusPane,
    getFocusedItemId,
    setFocusedItemId,
    cycleFocus,
    move: (paneId, target) => applyChoice(movePane(layoutState.value, paneId, target)),
    dockToEdge: (paneId, side) => applyChoice(dockPaneToEdge(layoutState.value, paneId, side)),
    reorder: (paneId, index) => {
      if (canReorderTab(layoutState.value, paneId, index)) {
        applyChoice(reorderTab(layoutState.value, paneId, index));
      }
    },
    activate,
    switchSessionTabs,
    pruneSessionTabs,
    setMode: (paneId, mode) => apply(setDockMode(layoutState.value, paneId, mode)),
    setCollapsed: (paneId, collapsed) => apply(setGroupCollapsed(layoutState.value, paneId, collapsed)),
    isCollapsed: (paneId) => !!findPaneGroup(layoutState.value.root, paneId)?.collapsed,
    close: (paneId) => applyChoice(closePane(layoutState.value, paneId)),
    ensurePane: (paneId) => {
      if (findPaneGroup(layoutState.value.root, paneId) || layoutState.value.closed.includes(paneId)) return;
      applyKeepingTabs(ensurePaneInLayout(layoutState.value, paneId));
    },
    forgetPane: (paneId) => {
      if (!findPaneGroup(layoutState.value.root, paneId) && !layoutState.value.closed.includes(paneId)) return;
      apply(forgetPaneInLayout(layoutState.value, paneId));
    },
    pruneUnregisteredPanes: () => {
      const registered = new Set(dockPaneRegistry.list().map(pane => pane.id));
      const containsUnregistered = [...listPanes(layoutState.value.root), ...layoutState.value.closed]
        .some(id => !registered.has(id));
      if (containsUnregistered) apply(prunePanesInLayout(layoutState.value, registered));
    },
    restore: (paneId, target) => applyChoice(restorePane(layoutState.value, paneId, target)),
    reset: () => {
      let next = resetLayout();
      for (const descriptor of listDockPanes()) {
        if (descriptor.dynamic) next = ensurePaneInLayout(next, descriptor.id);
      }
      applyChoice(next);
    },
    resize: (path, sizes) => apply(resizeSplit(layoutState.value, path, sizes)),
    load: (raw) => {
      try {
        apply(validateLayout(raw));
        return true;
      } catch {
        apply(createDefaultLayout());
        return false;
      }
    },
    loadPersisted,
    isOpen: (paneId) => !layoutState.value.closed.includes(paneId),
  };
}

/** Registry view for the View menu: every pane plus whether it is currently closed. */
export function listRegisteredPanes(layout: DockWorkspaceLayout) {
  void paneRegistryRevision.value;
  return listDockPanes().map(descriptor => ({
    ...descriptor,
    closed: layout.closed.includes(descriptor.id),
  }));
}

export { getPaneDescriptor };
