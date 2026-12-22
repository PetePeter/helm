// @vitest-environment jsdom

/**
 * Navigation store — unit tests.
 *
 * Tests cover:
 *   - Identity-based focus resolution + navList rebuild survival
 *   - navigateToSession — full UX transition
 *   - activateSession — thin preview
 *   - Overlay lifecycle (plan, settings)
 *   - Edge cases (missing session, empty navList, double-close)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { reactive } from 'vue';

// ── Mocks ──────────────────────────────────────────────────────────────


// terminal provider
const mockTm = {
  hasTerminal: vi.fn(() => true),
  switchTo: vi.fn(),
  getActiveSessionId: vi.fn(() => null),
  ensureTerminal: vi.fn(),
};

vi.mock('../renderer/runtime/terminal-provider.js', () => ({
  getTerminalManager: vi.fn(() => mockTm),
}));

// session-groups — real builders (the nav list is derived from them now); only
// the lookup helper is spied so call counts stay observable.
vi.mock('../renderer/session-groups.js', async (importActual) => ({
  ...(await importActual<typeof import('../renderer/session-groups.js')>()),
  findNavIndexBySessionId: vi.fn((navList: Array<{ type: string; id: string }>, sessionId: string) => {
    return navList.findIndex(item => item.type === 'session-card' && item.id === sessionId);
  }),
}));

// Dynamic imports — item-editor and chip-bar
const {
  mockHideItemEditor,
  mockChipBarClear,
  mockChipBarRefresh,
  mockSessionSetActive,
  mockGridPullToMain,
} = vi.hoisted(() => ({
  mockHideItemEditor: vi.fn(),
  mockChipBarClear: vi.fn(),
  mockChipBarRefresh: vi.fn(),
  mockSessionSetActive: vi.fn(),
  mockGridPullToMain: vi.fn(),
}));

vi.mock('../renderer/stores/item-editor-registry.js', () => ({
  hideItemEditor: mockHideItemEditor,
  showItemEditor: vi.fn(),
  showPlanInEditor: vi.fn(),
}));

vi.mock('../renderer/stores/chip-bar.js', () => ({
  useChipBarStore: vi.fn(() => ({
    clear: mockChipBarClear,
    refresh: mockChipBarRefresh,
  })),
}));

vi.mock('../renderer/plans/plan-screen.js', () => ({
  hidePlanScreen: vi.fn(),
  showPlanScreen: vi.fn(async () => {}),
  isPlanScreenVisible: vi.fn(() => false),
  handlePlanScreenDpad: vi.fn(),
  handlePlanScreenAction: vi.fn(() => false),
  onPlanAddDependency: vi.fn(),
  onPlanAddNode: vi.fn(),
  onPlanCleanup: vi.fn(),
  onPlanExportDirectory: vi.fn(),
  onPlanNodeApply: vi.fn(),
  onPlanNodeClick: vi.fn(),
  onPlanNodeComplete: vi.fn(),
  onPlanNodeDelete: vi.fn(),
  onPlanNodeEdit: vi.fn(),
  onPlanRemoveDependency: vi.fn(),
  planScreenState: { visible: false },
  getCurrentPlanDirPath: vi.fn(() => null),
}));

// ── Imports (after mocks) ──────────────────────────────────────────────

import { trackReturn } from '../renderer/grid/grid-return.js';
import { useNavigationStore } from '../renderer/stores/navigation.js';
import { state } from '../renderer/state.js';
import { sessionsState } from '../renderer/screens/sessions-state.js';
import { hidePlanScreen, showPlanScreen } from '../renderer/plans/plan-screen.js';

// ── Helpers ────────────────────────────────────────────────────────────

/**
 * Seed real session state so the derived nav list takes the requested shape.
 *
 * Group headers become directories (bookmarked, so empty ones still render);
 * session cards become sessions inside the directory that precedes them. The
 * nav list is a derivation now, so it cannot be assigned directly.
 */
function buildNavList(...items: Array<{ type: string; id: string }>): void {
  const sessions: any[] = [];
  const dirs: string[] = [];
  let dir = '/a';
  for (const item of items) {
    if (item.type === 'group-header') dir = item.id;
    if (!dirs.includes(dir)) dirs.push(dir);
    if (item.type === 'session-card') {
      sessions.push({ id: item.id, name: item.id, cliType: 'claude', processId: 0, workingDir: dir });
    }
  }
  sessionsState.groupPrefs = { order: [...dirs], collapsed: [], bookmarked: [...dirs] };
  state.sessions = sessions;
}

/** Position of a nav item in the derived list. */
function navIndex(type: string, id: string): number {
  return sessionsState.navList.findIndex(item => item.type === type && item.id === id);
}

function resetSingletons(): void {
  state.currentScreen = 'sessions';
  state.activeSessionId = null;
  state.recentSessionId = null;
  state.lastSelectedSessionId = null;
  state.sessions = [];
  sessionsState.showHiddenSessions = false;
  state.gridSessions.clear();
  sessionsState.sessionsFocusIndex = 0;
  sessionsState.cardColumn = 0;
  sessionsState.activeFocus = 'sessions';
  sessionsState.groupPrefs = { order: [], collapsed: [], bookmarked: [] };
}

// ── Tests ──────────────────────────────────────────────────────────────

describe('useNavigationStore', () => {
  let store: ReturnType<typeof useNavigationStore>;

  beforeEach(() => {
    setActivePinia(createPinia());
    resetSingletons();
    vi.clearAllMocks();
    mockTm.hasTerminal.mockReturnValue(true);
    (window as any).gamepadCli = {
      sessionSetActive: mockSessionSetActive,
      gridPullToMain: mockGridPullToMain,
    };
    store = useNavigationStore();
  });

  afterEach(() => {
    store.__dispose();
  });

  // ──────────────────────────────────────────────────────────────────────
  // Initialization
  // ──────────────────────────────────────────────────────────────────────

  describe('init', () => {
    it('seeds focusedNavItem from current sessionsState', () => {
      buildNavList(
        { type: 'group-header', id: '/projects' },
        { type: 'session-card', id: 'sess-1' },
      );
      sessionsState.sessionsFocusIndex = navIndex('session-card', 'sess-1');
      sessionsState.cardColumn = 2 as any;

      store.init();

      expect(store.focusedNavItem).toEqual({ id: 'sess-1', type: 'session-card' });
      expect(store.focusColumn).toBe(2);
    });

    it('leaves focusedNavItem null when navList is empty', () => {
      store.init();
      expect(store.focusedNavItem).toBeNull();
    });
  });

  // ──────────────────────────────────────────────────────────────────────
  // Focus resolution
  // ──────────────────────────────────────────────────────────────────────

  describe('resolveFocusIndex', () => {
    it('returns sessionsState index when focusedNavItem is null', () => {
      sessionsState.sessionsFocusIndex = 3;
      expect(store.resolveFocusIndex()).toBe(3);
    });

    it('finds item by identity in navList', () => {
      buildNavList(
        { type: 'group-header', id: '/a' },
        { type: 'session-card', id: 'sess-1' },
        { type: 'session-card', id: 'sess-2' },
      );
      store.focusedNavItem = { id: 'sess-2', type: 'session-card' };
      expect(store.resolveFocusIndex()).toBe(navIndex('session-card', 'sess-2'));
    });

    it('falls back to sessionsState index when item not found', () => {
      buildNavList({ type: 'session-card', id: 'sess-1' });
      sessionsState.sessionsFocusIndex = 0;
      store.focusedNavItem = { id: 'deleted', type: 'session-card' };
      expect(store.resolveFocusIndex()).toBe(0);
    });
  });

  describe('syncFocusIndex', () => {
    it('writes resolved index + column to sessionsState', () => {
      buildNavList(
        { type: 'group-header', id: '/a' },
        { type: 'session-card', id: 'sess-1' },
      );
      store.focusedNavItem = { id: 'sess-1', type: 'session-card' };
      store.focusColumn = 2 as any;

      store.syncFocusIndex();

      expect(sessionsState.sessionsFocusIndex).toBe(navIndex('session-card', 'sess-1'));
      expect(sessionsState.cardColumn).toBe(2);
    });
  });

  describe('syncSidebarToSession', () => {
    it('sets identity + column 0 and syncs to sessionsState', () => {
      buildNavList(
        { type: 'group-header', id: '/a' },
        { type: 'session-card', id: 'sess-1' },
        { type: 'session-card', id: 'sess-2' },
      );

      store.syncSidebarToSession('sess-2');

      expect(store.focusedNavItem).toEqual({ id: 'sess-2', type: 'session-card' });
      expect(store.focusColumn).toBe(0);
      expect(sessionsState.sessionsFocusIndex).toBe(navIndex('session-card', 'sess-2'));
      expect(sessionsState.cardColumn).toBe(0);
    });
  });

  // ──────────────────────────────────────────────────────────────────────
  // navigateToSession
  // ──────────────────────────────────────────────────────────────────────

  describe('navigateToSession', () => {
    beforeEach(() => {
      buildNavList(
        { type: 'group-header', id: '/a' },
        { type: 'session-card', id: 'sess-1' },
        { type: 'session-card', id: 'sess-2' },
      );
    });

    it('switches terminal and sets activeSessionId', async () => {
      await store.navigateToSession('sess-2');

      expect(mockTm.switchTo).toHaveBeenCalledWith('sess-2');
      expect(mockSessionSetActive).toHaveBeenCalledWith('sess-2');
      expect(state.activeSessionId).toBe('sess-2');
    });

    it('syncs sidebar focus to the target session', async () => {
      await store.navigateToSession('sess-2');

      expect(store.focusedNavItem).toEqual({ id: 'sess-2', type: 'session-card' });
      expect(sessionsState.sessionsFocusIndex).toBe(navIndex('session-card', 'sess-2'));
    });

    it('cleans up draft editor and chip bar', async () => {
      await store.navigateToSession('sess-1');

      expect(mockHideItemEditor).toHaveBeenCalled();
      expect(mockChipBarClear).toHaveBeenCalled();
    });

    it('refreshes chip bar for new session', async () => {
      await store.navigateToSession('sess-1');

      expect(mockChipBarRefresh).toHaveBeenCalledWith('sess-1');
    });

    it('picking a session that is in a grid pulls it back to the main terminal', async () => {
      state.gridSessions.add('sess-2');
      mockGridPullToMain.mockResolvedValue({ success: true });
      mockTm.hasTerminal.mockReturnValue(true);

      const result = await store.navigateToSession('sess-2');

      expect(mockGridPullToMain).toHaveBeenCalledWith('sess-2');
      expect(mockTm.switchTo).toHaveBeenCalledWith('sess-2');
      expect(state.activeSessionId).toBe('sess-2');
      expect(result.kind).toBe('local-terminal');
    });

    it('waits for the returning terminal before switching to it', async () => {
      state.gridSessions.add('sess-2');
      mockGridPullToMain.mockResolvedValue({ success: true });
      mockTm.hasTerminal.mockReturnValue(true);
      let adopted = false;
      trackReturn('sess-2', new Promise<void>((resolve) => setTimeout(() => { adopted = true; resolve(); }, 20)));
      mockTm.switchTo.mockImplementation(() => { expect(adopted).toBe(true); });

      await store.navigateToSession('sess-2');

      expect(mockTm.switchTo).toHaveBeenCalledWith('sess-2');
    });

    it('stays put and reports unavailable when main refuses to hand the session back', async () => {
      state.gridSessions.add('sess-2');
      state.activeSessionId = 'sess-1';
      mockGridPullToMain.mockResolvedValue({ success: false, error: 'Session is not in a grid' });

      const result = await store.navigateToSession('sess-2');

      expect(result.kind).toBe('unavailable');
      expect(state.activeSessionId).toBe('sess-1');
      expect(mockTm.switchTo).not.toHaveBeenCalled();
    });

    // Regression: closing Plans here pulled Terminal in front of a session left on Chat.
    it('leaves the planner alone — what shows belongs to the dock', async () => {
      await store.navigateToSession('sess-1');

      expect(hidePlanScreen).not.toHaveBeenCalled();
      expect(mockTm.switchTo).toHaveBeenCalledWith('sess-1');
    });

    it('clears restore context when dismissing plan', async () => {
      store.focusedNavItem = { id: 'sess-1', type: 'session-card' };
      await store.openPlan('/projects');

      // Now navigate away
      await store.navigateToSession('sess-2');

      const ctx = store.__getRestoreContext();
      expect(ctx.savedFocusItem).toBeNull();
    });

    it('does NOT commit activeSessionId when terminal has no matching pane', async () => {
      mockTm.hasTerminal.mockReturnValue(false);
      state.activeSessionId = 'sess-1';

      const result = await store.navigateToSession('nonexistent');

      expect(mockTm.switchTo).not.toHaveBeenCalled();
      expect(state.activeSessionId).toBe('sess-1');
      expect(result.kind).toBe('unavailable');
    });

    it('returns ActivationResult for each branch', async () => {
      // local-terminal
      mockTm.hasTerminal.mockReturnValue(true);
      let result = await store.navigateToSession('sess-1');
      expect(result.kind).toBe('local-terminal');
      expect(result.sessionId).toBe('sess-1');

      // in a grid: brought back, then local
      state.gridSessions.add('sess-2');
      mockGridPullToMain.mockResolvedValue({ success: true });
      result = await store.navigateToSession('sess-2');
      expect(result.kind).toBe('local-terminal');
      expect(result.sessionId).toBe('sess-2');
      state.gridSessions.delete('sess-2');

      // unavailable
      mockTm.hasTerminal.mockReturnValue(false);
      result = await store.navigateToSession('nonexistent');
      expect(result.kind).toBe('unavailable');
      expect(result.sessionId).toBe('nonexistent');
    });
  });

  // ──────────────────────────────────────────────────────────────────────
  // activateSession
  // ──────────────────────────────────────────────────────────────────────

  describe('activateSession', () => {
    it('switches terminal and sets activeSessionId', () => {
      store.activateSession('sess-1');

      expect(mockTm.switchTo).toHaveBeenCalledWith('sess-1');
      expect(mockSessionSetActive).toHaveBeenCalledWith('sess-1');
      expect(state.activeSessionId).toBe('sess-1');
    });

    it('refreshes chip bar for the activated session', () => {
      store.activateSession('sess-1');

      expect(mockChipBarRefresh).toHaveBeenCalledWith('sess-1');
    });

    it('does NOT clean up drafts or chip bar', () => {
      store.activateSession('sess-1');

      expect(mockHideItemEditor).not.toHaveBeenCalled();
      expect(mockChipBarClear).not.toHaveBeenCalled();
    });

    it('does NOT sync sidebar focus', () => {
      buildNavList(
        { type: 'session-card', id: 'sess-1' },
        { type: 'session-card', id: 'sess-2' },
      );
      sessionsState.sessionsFocusIndex = 0;

      store.activateSession('sess-2');

      // Sidebar index unchanged
      expect(sessionsState.sessionsFocusIndex).toBe(0);
    });

    it('does not call switchTo when terminal has no matching session', () => {
      mockTm.hasTerminal.mockReturnValue(false);

      const result = store.activateSession('nonexistent');

      expect(mockTm.switchTo).not.toHaveBeenCalled();
      expect(state.activeSessionId).toBeNull();
      expect(mockChipBarRefresh).not.toHaveBeenCalled();
      expect(result.kind).toBe('unavailable');
      expect(result.sessionId).toBe('nonexistent');
    });
  });

  // ──────────────────────────────────────────────────────────────────────
  // Plan lifecycle
  // ──────────────────────────────────────────────────────────────────────

  describe('openPlan', () => {
    it('leaves the active session unchanged and does not save plan restore context', async () => {
      state.activeSessionId = 'sess-1';
      store.focusedNavItem = { id: 'sess-1', type: 'session-card' };

      await store.openPlan('/projects');

      const ctx = store.__getRestoreContext();
      expect(state.activeSessionId).toBe('sess-1');
      expect(ctx.savedFocusItem).toEqual({ id: 'sess-1', type: 'session-card' });
    });

    it('shows the planner on the requested directory', async () => {
      await store.openPlan('/projects');

      expect(showPlanScreen).toHaveBeenCalledWith('/projects');
    });

  });

  describe('closePlan', () => {
    it('leaves the planner', async () => {
      await store.closePlan();

      expect(hidePlanScreen).toHaveBeenCalled();
    });

    it('does not switch terminals or rewrite the active session', async () => {
      state.activeSessionId = 'sess-1';
      store.focusedNavItem = { id: 'sess-1', type: 'session-card' };
      await store.openPlan('/projects');

      state.activeSessionId = 'sess-2';
      mockTm.switchTo.mockClear();

      await store.closePlan();

      expect(mockTm.switchTo).not.toHaveBeenCalled();
      expect(state.activeSessionId).toBe('sess-2');
    });

    it('restores sidebar focus', async () => {
      buildNavList(
        { type: 'group-header', id: '/a' },
        { type: 'session-card', id: 'sess-1' },
        { type: 'session-card', id: 'sess-2' },
      );
      store.focusedNavItem = { id: 'sess-2', type: 'session-card' };
      sessionsState.sessionsFocusIndex = navIndex('session-card', 'sess-2');
      state.activeSessionId = 'sess-2';
      await store.openPlan('/projects');

      await store.closePlan();

      expect(store.focusedNavItem).toEqual({ id: 'sess-2', type: 'session-card' });
      expect(sessionsState.sessionsFocusIndex).toBe(navIndex('session-card', 'sess-2'));
    });

    it('refreshes chip bar for restored session', async () => {
      state.activeSessionId = 'sess-1';
      await store.openPlan('/projects');

      await store.closePlan();

      expect(mockChipBarRefresh).toHaveBeenCalledWith('sess-1');
    });

    it('handles missing previous session gracefully', async () => {
      // No previous session
      state.activeSessionId = null;
      await store.openPlan('/projects');

      mockTm.hasTerminal.mockReturnValue(false);
      await store.closePlan();

      expect(mockTm.switchTo).not.toHaveBeenCalled();
    });

    it('clears restore context', async () => {
      state.activeSessionId = 'sess-1';
      await store.openPlan('/a');

      await store.closePlan();

      const ctx = store.__getRestoreContext();
      expect(ctx.savedFocusItem).toBeNull();
    });
  });

  // ──────────────────────────────────────────────────────────────────────
  // Settings
  // ──────────────────────────────────────────────────────────────────────

  describe('openSettings / closeSettings', () => {
    it('sets currentScreen to settings', () => {
      store.openSettings();
      expect(state.currentScreen).toBe('settings');
    });

    it('sets currentScreen back to sessions', () => {
      state.currentScreen = 'settings';
      store.closeSettings();
      expect(state.currentScreen).toBe('sessions');
    });
  });

  // ──────────────────────────────────────────────────────────────────────
  // navList rebuild — identity-based focus survival
  // ──────────────────────────────────────────────────────────────────────

  describe('onNavListRebuilt', () => {
    it('keeps an active hidden row reachable while filtering other hidden rows', () => {
      state.activeSessionId = 'active-hidden';
      state.sessions = [
        { id: 'active-hidden', name: 'Active', cliType: 'claude', processId: 1, workingDir: '/a', hidden: true },
        { id: 'other-hidden', name: 'Hidden', cliType: 'claude', processId: 2, workingDir: '/a', hidden: true },
        { id: 'visible', name: 'Visible', cliType: 'claude', processId: 3, workingDir: '/a' },
        { id: 'remote-hidden', name: 'Remote', cliType: 'claude', processId: 4, workingDir: '/a', hidden: true, remote: { peerId: 'peer-a', sessionId: 'remote-1' } },
      ];
      sessionsState.groupPrefs = { order: ['/a'], collapsed: [], bookmarked: [] };

      expect(sessionsState.visibleSessions.map(session => session.id)).toEqual(['active-hidden', 'visible', 'remote-hidden']);
      expect(navIndex('session-card', 'active-hidden')).toBeGreaterThanOrEqual(0);
      expect(navIndex('session-card', 'other-hidden')).toBe(-1);
      expect(navIndex('session-card', 'remote-hidden')).toBeGreaterThanOrEqual(0);
      expect(sessionsState.hiddenSessionCount).toBe(2);

      sessionsState.showHiddenSessions = true;
      expect(navIndex('session-card', 'other-hidden')).toBeGreaterThanOrEqual(0);
    });

    it('re-derives index when focused item moves position', () => {
      store.focusedNavItem = { id: 'sess-2', type: 'session-card' };
      sessionsState.sessionsFocusIndex = 1;

      // Rebuild navList with sess-2 at a new position
      buildNavList(
        { type: 'group-header', id: '/a' },
        { type: 'session-card', id: 'sess-NEW' },
        { type: 'session-card', id: 'sess-2' },
      );

      store.onNavListRebuilt();

      expect(sessionsState.sessionsFocusIndex).toBe(navIndex('session-card', 'sess-2'));
    });

    it('falls back to active session when focused item is gone', () => {
      store.focusedNavItem = { id: 'deleted-session', type: 'session-card' };
      state.activeSessionId = 'sess-1';

      buildNavList(
        { type: 'group-header', id: '/a' },
        { type: 'session-card', id: 'sess-1' },
      );

      store.onNavListRebuilt();

      expect(sessionsState.sessionsFocusIndex).toBe(navIndex('session-card', 'sess-1'));
      expect(store.focusedNavItem).toEqual({ id: 'sess-1', type: 'session-card' });
    });

    it('clamps index when both focused item and active session are gone', () => {
      store.focusedNavItem = { id: 'deleted', type: 'session-card' };
      state.activeSessionId = 'also-deleted';
      sessionsState.sessionsFocusIndex = 5;

      buildNavList(
        { type: 'group-header', id: '/a' },
        { type: 'session-card', id: 'sess-only' },
      );

      store.onNavListRebuilt();

      expect(sessionsState.sessionsFocusIndex).toBe(navIndex('session-card', 'sess-only')); // clamped to max
      expect(store.focusedNavItem).toEqual({ id: 'sess-only', type: 'session-card' });
    });

    it('no-ops when focusedNavItem is null', () => {
      store.focusedNavItem = null;
      sessionsState.sessionsFocusIndex = 42;

      store.onNavListRebuilt();

      expect(sessionsState.sessionsFocusIndex).toBe(42); // unchanged
    });

    it('handles empty navList without crashing', () => {
      store.focusedNavItem = { id: 'sess-1', type: 'session-card' };
      sessionsState.sessionsFocusIndex = 5;
      buildNavList();

      store.onNavListRebuilt();

      expect(sessionsState.sessionsFocusIndex).toBe(0); // clamped to 0
    });
  });

  // ──────────────────────────────────────────────────────────────────────
  // Overlay chaining edge cases
  // ──────────────────────────────────────────────────────────────────────

  describe('plan navigation transitions', () => {
    it('navigateToSession from overlay clears all restore context', async () => {
      state.activeSessionId = 'original';
      store.focusedNavItem = { id: 'original', type: 'session-card' };
      await store.openPlan('/a');

      buildNavList({ type: 'session-card', id: 'target' });
      await store.navigateToSession('target');

      const ctx = store.__getRestoreContext();
      expect(ctx.savedFocusItem).toBeNull();
    });
  });

  // ──────────────────────────────────────────────────────────────────────
  // __dispose
  // ──────────────────────────────────────────────────────────────────────

  describe('__dispose', () => {
    it('resets all internal state', () => {
      store.init();
      store.focusedNavItem = { id: 'sess-1', type: 'session-card' };
      store.focusColumn = 3 as any;

      store.__dispose();

      expect(store.focusedNavItem).toBeNull();
      expect(store.focusColumn).toBe(0);
      expect(store.__getRestoreContext()).toEqual({
        savedFocusItem: null,
      });
    });
  });

  // ──────────────────────────────────────────────────────────────────────
  // Integration — user journeys
  // ──────────────────────────────────────────────────────────────────────

  describe('integration — user journeys', () => {
    it('session → plan → session leaves session navigation authoritative', async () => {
      store.init();
      buildNavList(
        { type: 'session-card', id: 'sess-1' },
        { type: 'session-card', id: 'sess-2' },
      );
      state.activeSessionId = 'sess-1';
      store.focusedNavItem = { id: 'sess-1', type: 'session-card' };
      sessionsState.sessionsFocusIndex = navIndex('session-card', 'sess-1');

      await store.openPlan('/projects');

      state.activeSessionId = 'sess-2';

      mockTm.switchTo.mockClear();

      await store.closePlan();

      expect(mockTm.switchTo).not.toHaveBeenCalled();
      expect(state.activeSessionId).toBe('sess-2');
      expect(store.focusedNavItem).toEqual({ id: 'sess-1', type: 'session-card' });
    });

    it('Ctrl+Tab sidebar sync', () => {
      store.init();
      buildNavList(
        { type: 'session-card', id: 'sess-1' },
        { type: 'session-card', id: 'sess-2' },
        { type: 'session-card', id: 'sess-3' },
      );

      store.activateSession('sess-2');
      store.syncSidebarToSession('sess-2');

      expect(state.activeSessionId).toBe('sess-2');
      expect(store.focusedNavItem).toEqual({ id: 'sess-2', type: 'session-card' });
      expect(sessionsState.sessionsFocusIndex).toBe(navIndex('session-card', 'sess-2'));
    });

    it('navList rebuild preserves focused identity', () => {
      store.init();
      buildNavList(
        { type: 'group-header', id: '/a' },
        { type: 'session-card', id: 'sess-1' },
        { type: 'session-card', id: 'sess-2' },
      );
      store.focusedNavItem = { id: 'sess-2', type: 'session-card' };
      sessionsState.sessionsFocusIndex = navIndex('session-card', 'sess-2');

      // Rebuild with different order — sess-2 moves up one slot
      buildNavList(
        { type: 'group-header', id: '/b' },
        { type: 'session-card', id: 'sess-2' },
        { type: 'session-card', id: 'sess-1' },
      );

      store.onNavListRebuilt();

      expect(sessionsState.sessionsFocusIndex).toBe(navIndex('session-card', 'sess-2'));
      expect(store.focusedNavItem).toEqual({ id: 'sess-2', type: 'session-card' });
    });

    it('navList rebuild — focused item removed → falls back to active session', () => {
      store.init();
      buildNavList(
        { type: 'session-card', id: 'sess-1' },
        { type: 'session-card', id: 'sess-2' },
      );
      store.focusedNavItem = { id: 'sess-2', type: 'session-card' };
      sessionsState.sessionsFocusIndex = navIndex('session-card', 'sess-2');
      state.activeSessionId = 'sess-1';

      // Rebuild WITHOUT sess-2
      buildNavList(
        { type: 'session-card', id: 'sess-1' },
        { type: 'session-card', id: 'sess-3' },
      );

      store.onNavListRebuilt();

      expect(sessionsState.sessionsFocusIndex).toBe(navIndex('session-card', 'sess-1'));
      expect(store.focusedNavItem).toEqual({ id: 'sess-1', type: 'session-card' });
    });

    it('reconcileTerminalSwitch after destroyTerminal', async () => {
      store.init();
      buildNavList(
        { type: 'session-card', id: 'sess-1' },
        { type: 'session-card', id: 'sess-2' },
      );
      state.activeSessionId = 'sess-1';

      await store.reconcileTerminalSwitch('sess-2');

      expect(state.activeSessionId).toBe('sess-2');
      expect(store.focusedNavItem).toEqual({ id: 'sess-2', type: 'session-card' });
      expect(sessionsState.sessionsFocusIndex).toBe(navIndex('session-card', 'sess-2'));
      expect(mockChipBarRefresh).toHaveBeenCalledWith('sess-2');
    });

    it('rapid D-pad switching convergence', () => {
      store.init();
      buildNavList(
        { type: 'session-card', id: 'sess-1' },
        { type: 'session-card', id: 'sess-2' },
        { type: 'session-card', id: 'sess-3' },
      );

      store.activateSession('sess-1');
      store.activateSession('sess-2');
      store.activateSession('sess-3');

      expect(state.activeSessionId).toBe('sess-3');
      expect(mockTm.switchTo).toHaveBeenCalledTimes(3);
    });
  });
});
