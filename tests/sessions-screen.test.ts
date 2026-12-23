/**
 * Sessions screen — vertical session list + quick spawn grid.
 *
 * Two navigation zones: session cards (top) and spawn buttons (bottom).
 * Replaces the old 3-panel launcher layout tests.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { usePeers, resetPeersStateForTesting } from '../renderer/composables/usePeers.js';

// ---------------------------------------------------------------------------
// Mocks — declared BEFORE vi.mock() calls so hoisted references resolve
// ---------------------------------------------------------------------------

const mockSessionGetAll = vi.fn<() => Promise<any[]>>().mockResolvedValue([]);
const mockSessionSetActive = vi.fn().mockResolvedValue(undefined);
const mockSessionClose = vi.fn().mockResolvedValue({ success: true });
const mockCanonicalCloseSession = vi.fn().mockResolvedValue(true);
const mockSessionSetState = vi.fn().mockResolvedValue(undefined);
const mockConfigGetCliTypes = vi.fn<() => Promise<string[]>>().mockResolvedValue([]);
const mockConfigGetWorkingDirs = vi.fn<() => Promise<any[]>>().mockResolvedValue([]);
const mockConfigGetSpawnCommand = vi.fn().mockResolvedValue({ command: 'claude', args: [] });
const mockConfigGetSessionGroupPrefs = vi.fn().mockResolvedValue({ order: [], collapsed: [] });
const mockConfigSetSessionGroupPrefs = vi.fn().mockResolvedValue({ success: true });
const mockConfigGetSortPrefs = vi.fn().mockResolvedValue({ field: 'state', direction: 'asc' });
const mockConfigSetSortPrefs = vi.fn().mockResolvedValue(undefined);
const mockCreateTerminal = vi.fn().mockResolvedValue(true);
const mockPlanDoingForSession = vi.fn<(sessionId: string) => Promise<any[]>>().mockResolvedValue([]);
const mockDraftList = vi.fn<(sessionId: string) => Promise<any[]>>().mockResolvedValue([]);
const mockPlanCreate = vi.fn();

const mockDestroyTerminal = vi.fn();

const mockLogEvent = vi.fn();
const mockGetCliDisplayName = vi.fn((type: string) => type || 'Unknown');
const mockRenderFooterBindings = vi.fn();
const mockSwitchTo = vi.fn();
const mockSetCloseConfirmCallback = vi.fn();
const mockIsAnyBridgeModalVisible = vi.fn(() => false);
const mockCloseConfirm = { visible: false, sessionId: '', sessionName: '' };
const mockHidePlanScreen = vi.fn();
const mockShowPlanScreen = vi.fn();
let mockPlanScreenVisible = false;
let mockCurrentPlanDirPath: string | null = null;

const mockActivateSession = vi.fn();
const mockOpenPlan = vi.fn();
const mockNavigateToSession = vi.fn();

vi.mock('../renderer/stores/navigation.js', () => ({
  useNavigationStore: () => ({
    activateSession: mockActivateSession,
    openPlan: mockOpenPlan,
    navigateToSession: mockNavigateToSession,
    syncSidebarToSession: vi.fn(),
    onNavListRebuilt: vi.fn(),
  }),
}));

vi.mock('../renderer/utils.js', () => {
  const dirMap: Record<string, string> = {
    DPadUp: 'up',
    DPadDown: 'down',
    DPadLeft: 'left',
    DPadRight: 'right',
    // Left/right sticks excluded — only used for CLI bindings, not UI navigation
  };
  return {
    logEvent: mockLogEvent,
    getCliDisplayName: mockGetCliDisplayName,
    renderFooterBindings: mockRenderFooterBindings,
    toDirection: (button: string) => dirMap[button] ?? null,
  };
});

const mockShowSessionMenu = vi.fn();
vi.mock('../renderer/stores/modal-bridge.js', () => ({
  closeConfirm: mockCloseConfirm,
  setCloseConfirmCallback: mockSetCloseConfirmCallback,
  isAnyBridgeModalVisible: mockIsAnyBridgeModalVisible,
  showSessionMenu: (...args: unknown[]) => mockShowSessionMenu(...args),
}));

vi.mock('../renderer/plans/plan-screen.js', () => ({
  showPlanScreen: (...args: unknown[]) => {
    mockPlanScreenVisible = true;
    return mockShowPlanScreen(...args);
  },
  hidePlanScreen: (...args: unknown[]) => {
    mockPlanScreenVisible = false;
    return mockHidePlanScreen(...args);
  },
  isPlanScreenVisible: () => mockPlanScreenVisible,
  getCurrentPlanDirPath: () => mockCurrentPlanDirPath,
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildSidebarDom(): void {
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = vi.fn();
  }

  document.body.innerHTML = `
    <section id="screen-sessions" class="screen screen--active sessions-screen-section">
      <div class="sessions-list-shell">
        <div class="sessions-list" id="sessionsList"></div>
        <div id="sessionsEmpty" style="display:none">
          No active sessions
        </div>
      </div>
    </section>
    <div class="spawn-section" id="schedulerSection">
      <h3 class="section-label">Scheduler</h3>
    </div>
    <div class="spawn-section" id="quickSpawnSection">
      <h3 class="section-label">Quick Spawn</h3>
      <div class="spawn-grid" id="spawnGrid"></div>
    </div>
    <div class="spawn-section" id="plannerSection">
      <h3 class="section-label">Project Planner</h3>
      <div class="plans-grid" id="plansGrid"></div>
    </div>
    <div id="panelSplitter"></div>
    <p id="statusTotalSessions">0</p>
    <p id="statusActiveSessions">0</p>
  `;
}

async function getState() {
  return (await import('../renderer/state.js')).state;
}

async function getSessionsState() {
  return (await import('../renderer/screens/sessions-state.js')).sessionsState;
}

async function getSessions() {
  return await import('../renderer/screens/sessions.js');
}

/** Flush the microtask queue so async fire-and-forget calls complete. */
async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(0);
}

/** Load sessions data and wait for rendering to complete. */
async function loadAndFlush(
  mod: Awaited<ReturnType<typeof getSessions>>,
): Promise<void> {
  await mod.loadSessions();
  await flush();
}

function makeSessions(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `s-${i}`,
    name: `Session ${i}`,
    cliType: 'claude-code',
    processId: 1000 + i,

  }));
}

/** Mock TerminalManager that returns configured sessions. */
function createMockTerminalManager(sessionData: Array<{ id: string; cliType: string; name?: string; title?: string }>) {
  const sessionsMap = new Map(sessionData.map(s => [s.id, { sessionId: s.id, cliType: s.cliType, name: s.name || s.cliType, title: s.title }]));
  return {
    getSessionIds: () => Array.from(sessionsMap.keys()),
    getSession: (id: string) => sessionsMap.get(id),
    getManagedSessions: () => Array.from(sessionsMap.values()).map((session) => ({
      id: session.sessionId,
      name: session.name,
      cliType: session.cliType,
      processId: 0,
      title: session.title,
    })),
    hydrateFromStore: async () => {
      const stored = await (window as any).sessionStore.load();
      const merged = new Map(stored.map((session: any) => [session.id, session]));
      for (const session of sessionsMap.values()) {
        merged.set(session.sessionId, {
          ...(merged.get(session.sessionId) ?? {}),
          id: session.sessionId,
          name: session.name,
          cliType: session.cliType,
          processId: 0,
          title: session.title,
        });
      }
      return Array.from(merged.values());
    },
    getActiveSessionId: () => null,
    hasTerminal: (id: string) => sessionsMap.has(id),
    switchTo: mockSwitchTo,
    focusActive: vi.fn(),
    fitActive: vi.fn(),
    createTerminal: mockCreateTerminal,
    destroyTerminal: mockDestroyTerminal,
    renameSession: vi.fn((id: string, newName: string) => {
      const s = sessionsMap.get(id);
      if (s) s.name = newName;
    }),
  };
}

// ---------------------------------------------------------------------------
// Test Suite
// ---------------------------------------------------------------------------

describe('Sessions Screen', () => {
  let state: Awaited<ReturnType<typeof getState>>;
  let sessions: Awaited<ReturnType<typeof getSessions>>;
  let sessionsState: Awaited<ReturnType<typeof getSessionsState>>;
  const keyHandlerCleanups: Array<() => void> = [];
  let uninstallKeyRouter: (() => void) | null = null;
  /** Stands in for the modal systems the shell reads via isKeyboardModalOpen(). */
  let modalOpenForTest = false;
  let focusedPaneForTest = 'sessions';

  /** Set terminal manager sessions for loadAndFlush. */
  function setMockTerminalSessions(sessionsData: ReturnType<typeof makeSessions>): void {
    sessions.setTerminalManagerGetter(() => createMockTerminalManager(
      sessionsData.map(s => ({ id: s.id, cliType: s.cliType, title: (s as any).title }))
    ));
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    buildSidebarDom();

    (window as any).gamepadCli = {
      sessionSetActive: mockSessionSetActive,
      sessionClose: mockSessionClose,
      sessionSetState: mockSessionSetState,
      sessionRename: vi.fn().mockResolvedValue({ success: true }),
      configGetCliTypes: mockConfigGetCliTypes,
      configGetWorkingDirs: mockConfigGetWorkingDirs,
      configGetSpawnCommand: mockConfigGetSpawnCommand,
      configGetSessionGroupPrefs: mockConfigGetSessionGroupPrefs,
      configSetSessionGroupPrefs: mockConfigSetSessionGroupPrefs,
      configGetSortPrefs: mockConfigGetSortPrefs,
      configSetSortPrefs: mockConfigSetSortPrefs,
      draftList: mockDraftList,
      planCreate: mockPlanCreate,
      planStartableForDir: vi.fn().mockResolvedValue([]),
      planDoingForSession: mockPlanDoingForSession,
      onPlanChanged: vi.fn(() => vi.fn()),
    };
    (window as any).sessionStore = {
      load: mockSessionGetAll,
    };

    state = await getState();
    sessionsState = await getSessionsState();
    sessions = await getSessions();

    // Sensible defaults — individual tests override as needed
    sessions.setTerminalManagerGetter(() => createMockTerminalManager([]));
    mockConfigGetCliTypes.mockResolvedValue(['claude-code', 'copilot-cli']);
    mockConfigGetSpawnCommand.mockResolvedValue({ command: 'claude', args: [] });
    mockCreateTerminal.mockResolvedValue(true);
    mockDraftList.mockResolvedValue([]);
    mockPlanCreate.mockReset();
    mockPlanCreate.mockResolvedValue({ id: 'plan-1' });
    mockConfigGetWorkingDirs.mockResolvedValue([
      { name: 'project-a', path: '/projects/a' },
      { name: 'project-b', path: '/projects/b' },
    ]);
    mockPlanDoingForSession.mockResolvedValue([]);
    mockPlanScreenVisible = false;
    mockCurrentPlanDirPath = null;
    mockHidePlanScreen.mockReset();
    mockShowPlanScreen.mockReset();
    mockOpenPlan.mockReset();
    mockNavigateToSession.mockReset();
    mockActivateSession.mockReset();
    mockActivateSession.mockImplementation((sessionId: string) => {
      state.activeSessionId = sessionId;
      return { kind: 'local-terminal', sessionId };
    });
    mockSwitchTo.mockReset();
    state.recentSessionId = null;
    state.lastSelectedSessionId = null;
    modalOpenForTest = false;
    focusedPaneForTest = 'sessions';

    // Navigation keys and Ctrl+Shift+W are workspace/pane handlers on the shared
    // keyboard router now, not a listener owned by sessions.ts. Register the
    // same wiring the shell uses so these tests still exercise the real path.
    const { installKeyRouter, registerKeyHandler } = await import('../renderer/keyboard/router.js');
    const { createWorkspaceKeyHandlers } = await import('../renderer/keyboard/handlers/workspace-keys.js');

    for (const handler of createWorkspaceKeyHandlers({
      activatePane: () => {},
      cycleSession: () => {},
      jumpToSession: () => false,
      fireChipAction: () => false,
      spawnSession: () => {},
      closeActiveSession: () => {
        if (state.activeSessionId) sessions.confirmCloseSessionById(state.activeSessionId, mockCanonicalCloseSession);
      },
    })) {
      keyHandlerCleanups.push(registerKeyHandler(handler));
    }

    keyHandlerCleanups.push(registerKeyHandler({
      id: 'pane-navigation',
      scope: 'pane',
      claims: (ctx) => !ctx.isFocused('terminal') && ctx.scope !== 'terminal',
      handle: (ctx) => {
        if (ctx.event.ctrlKey || ctx.event.altKey || ctx.event.metaKey) return false;
        const button = sessions.NAVIGATION_KEY_BUTTONS[ctx.key];
        if (!button) return false;
        sessions.handleSessionsScreenButton(button, mockCanonicalCloseSession);
        return true;
      },
    }));

    uninstallKeyRouter = installKeyRouter({
      getActiveSessionId: () => state.activeSessionId ?? null,
      getFocusedPane: () => focusedPaneForTest,
      isPaneVisible: () => true,
      isModalOpen: () => modalOpenForTest,
    });
  });

  afterEach(() => {
    for (const cleanup of keyHandlerCleanups.splice(0)) cleanup();
    uninstallKeyRouter?.();
    uninstallKeyRouter = null;
    vi.useRealTimers();
    vi.clearAllMocks();
    // Reset module-level bridges so tests don't leak state
    sessions.setDirPickerBridge(null as any);
    sessions.setTerminalManagerGetter(null as any);
    resetPeersStateForTesting();
    delete (window as Window & { helm?: unknown }).helm;
    Object.assign(sessionsState, {
      activeFocus: 'sessions',
      sessionsFocusIndex: 0,
      spawnFocusIndex: 0,
      plansFocusIndex: 0,
      cardColumn: 0,
      cliTypes: [],
      directories: [],
      editingSessionId: null,
      stateDropdownSessionId: null,
      stateDropdownFocusIndex: 0,
      renameDraft: '',
      renameSelectionStart: 0,
      renameSelectionEnd: 0,
      // navList/groups are derived from state.sessions — reset below.
      groupPrefs: { order: [], collapsed: [], bookmarked: [] },
    });
    Object.assign(state, {
      sessions: [],
      activeSessionId: null,
      currentScreen: 'sessions',
    });
    document.body.innerHTML = '';
  });

  // ==========================================================================
  // loadSessions — data loading and initialization
  // ==========================================================================

  describe('keyboard shortcuts', () => {

    it('Ctrl+Shift+W opens close confirm for the active terminal session', async () => {
      state.activeSessionId = 's-1';
      state.recentSessionId = 's-1';
      state.sessions = [{
        id: 's-1',
        name: 'Session 1',
        cliType: 'claude-code',
        processId: 1,
        workingDir: '/projects/a',
      }];

      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'W',
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }));
      await flush();

      expect(mockCloseConfirm.sessionId).toBe('s-1');
      expect(mockCloseConfirm.sessionName).toBe('Session 1');
      expect(mockSetCloseConfirmCallback).toHaveBeenCalledWith(expect.any(Function));
      await mockSetCloseConfirmCallback.mock.calls[0][0]('s-1');
      expect(mockCanonicalCloseSession).toHaveBeenCalledWith('s-1');
    });
  });

  // ==========================================================================
  // Navigation — sessions zone
  // ==========================================================================

  describe('Sessions zone navigation', () => {
    beforeEach(async () => {
      setMockTerminalSessions(makeSessions(3));
      await loadAndFlush(sessions);
    });

    it('DPadUp on session card navigates up, stops at the group header (no wrap)', () => {
      sessionsState.sessionsFocusIndex = 1; // first session card
      sessions.handleSessionsScreenButton('DPadUp'); // → group header (index 0)
      expect(sessionsState.sessionsFocusIndex).toBe(0);
      expect(sessionsState.activeFocus).toBe('sessions');
      // From the group header (index 0), DPadUp is a no-op
      sessionsState.sessionsFocusIndex = 0;
      sessions.handleSessionsScreenButton('DPadUp');
      expect(sessionsState.sessionsFocusIndex).toBe(0);
    });

    it('DPadDown past last session switches to spawn zone', () => {
      sessionsState.sessionsFocusIndex = 3;
      sessions.handleSessionsScreenButton('DPadDown');
      expect(sessionsState.activeFocus).toBe('spawn');
      expect(sessionsState.spawnFocusIndex).toBe(0);
    });

    it('D-pad down auto-selects the focused session', () => {
      sessionsState.sessionsFocusIndex = 1; // first session card
      sessions.handleSessionsScreenButton('DPadDown');

      expect(mockActivateSession).toHaveBeenCalledWith('s-1');
      expect(mockNavigateToSession).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // Navigation — spawn zone
  // ==========================================================================

  describe('Spawn zone navigation', () => {
    beforeEach(async () => {
      setMockTerminalSessions(makeSessions(2));
      mockConfigGetCliTypes.mockResolvedValue(['claude-code', 'copilot-cli', 'generic-terminal', 'powershell']);
      await loadAndFlush(sessions);

      // Navigate to spawn zone
      sessionsState.activeFocus = 'spawn';
      sessionsState.spawnFocusIndex = 0;
    });

    it('DPadUp past top row switches to sessions zone', () => {
      sessionsState.spawnFocusIndex = 0;
      sessions.handleSessionsScreenButton('DPadUp');
      expect(sessionsState.activeFocus).toBe('sessions');
      expect(sessionsState.sessionsFocusIndex).toBe(2);
    });

    it('A on a peer-owned tool passes its tool id and machine id to the picker bridge', async () => {
      const { useQuickSpawnStore } = await import('../renderer/stores/quick-spawn.js');
      Object.defineProperty(window, 'helm', {
        configurable: true,
        value: {
          peers: {
            peerCliTypes: vi.fn().mockResolvedValue([{ id: 'peer-cli-id', name: 'Peer CLI', kind: 'cli' }]),
          },
        },
      });
      usePeers().configuredPeers.value = [{
        id: 'peer-id',
        machineId: 'peer-machine',
        alias: 'Peer',
        address: 'peer:47474',
        direction: 'bidirectional',
        inbound: false,
        peerAllowsMe: true,
        enabled: true,
        online: true,
      }];
      await useQuickSpawnStore().selectMachine('peer-id');
      const bridge = vi.fn();
      sessions.setDirPickerBridge(bridge);

      sessionsState.spawnFocusIndex = 0;
      sessions.handleSessionsScreenButton('A');
      await flush();

      expect(bridge).toHaveBeenCalledWith('peer-cli-id', [], undefined, 'peer-id');
      expect(mockCreateTerminal).not.toHaveBeenCalled();
    });

  });

  // ==========================================================================
  // Spawn zone — odd item count (2-col navigation edge case)
  // ==========================================================================

  // ==========================================================================
  // Actions — doSpawn
  // ==========================================================================

  // ==========================================================================
  // Actions — spawnNewSession
  // ==========================================================================

  // ==========================================================================
  // Actions — X button falls through to config bindings
  // ==========================================================================

  // ==========================================================================
  // Keyboard fallback
  // ==========================================================================

  describe('Keyboard fallback', () => {
    beforeEach(async () => {
      setMockTerminalSessions(makeSessions(3));
      await loadAndFlush(sessions);
    });

    function pressKey(key: string): void {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      document.dispatchEvent(event);
    }

    it('stands down while a modal owns the keyboard', () => {
      modalOpenForTest = true;

      pressKey('ArrowDown');

      expect(sessionsState.sessionsFocusIndex).toBe(0);
    });

    it('keyboard is ignored when the terminal pane holds focus', () => {
      focusedPaneForTest = 'terminal';
      const indexBefore = sessionsState.sessionsFocusIndex;

      pressKey('ArrowDown');

      expect(sessionsState.sessionsFocusIndex).toBe(indexBefore);
    });

    it('keyboard fallback is skipped when xterm has DOM focus', () => {
      // Simulate xterm.js having focus (user is typing in terminal)
      const xtermEl = document.createElement('div');
      xtermEl.className = 'xterm';
      const textarea = document.createElement('textarea');
      xtermEl.appendChild(textarea);
      document.body.appendChild(xtermEl);
      textarea.focus();

      const indexBefore = sessionsState.sessionsFocusIndex;
      pressKey('ArrowDown');
      expect(sessionsState.sessionsFocusIndex).toBe(indexBefore);

      // Cleanup
      document.body.removeChild(xtermEl);
    });

    it('keyboard fallback is skipped when an input element has DOM focus', () => {
      const input = document.createElement('input');
      input.className = 'session-rename-input';
      document.body.appendChild(input);
      input.focus();

      const indexBefore = sessionsState.sessionsFocusIndex;
      pressKey('Enter');
      expect(sessionsState.sessionsFocusIndex).toBe(indexBefore);
      pressKey('Escape');
      expect(sessionsState.activeFocus).toBe('sessions');

      document.body.removeChild(input);
    });
  });

  // ==========================================================================
  // Pre-focus active session on load
  // ==========================================================================

  // ==========================================================================
  // Focus clamping on reload
  // ==========================================================================

  // ==========================================================================
  // syncSessionHighlight
  // ==========================================================================

  // ==========================================================================
  // setDirPickerBridge
  // ==========================================================================

  // ==========================================================================
  // Session state management
  // ==========================================================================

  describe('session state management', () => {

    it('setSessionState with different value does trigger loadSessions', async () => {
      sessions.setSessionState('s-0', 'implementing');
      await flush();

      mockSessionGetAll.mockClear();

      sessions.setSessionState('s-0', 'planning');
      await flush();

      expect(mockSessionGetAll).toHaveBeenCalled();
      expect(sessions.getSessionState('s-0')).toBe('planning');

      sessions.removeSessionState('s-0');
    });
  });

  // ==========================================================================
  // Horizontal card sub-navigation
  // ==========================================================================

  describe('horizontal card sub-navigation', () => {
    beforeEach(async () => {
      const data = makeSessions(3);
      mockSessionGetAll.mockResolvedValue(data);
      state.sessions = data;
      setMockTerminalSessions(data);
      await loadAndFlush(sessions);
      sessionsState.activeFocus = 'sessions';
      sessionsState.sessionsFocusIndex = 1;
      sessionsState.cardColumn = 0;
    });

    it('routes input-router session close through the injected canonical handler', async () => {
      const { ref } = await import('vue');
      const { useInputRouter } = await import('../renderer/composables/useInputRouter.js');
      const { useModalStack } = await import('../renderer/composables/useModalStack.js');
      useModalStack().clear();
      mockCloseConfirm.visible = false;
      mockIsAnyBridgeModalVisible.mockReturnValue(false);

      const router = useInputRouter({
        settingsVisible: ref(false),
        bindingEditorVisible: ref(false),
        itemEditorVisible: ref(false),
        itemEditorRef: ref(null) as never,
        settingsPanelRef: ref(null) as never,
        navStore: { closeSettings: vi.fn(), closePlan: vi.fn(), navigateToSession: vi.fn() },
        focusedPaneId: ref('sessions') as never,
        closeSession: mockCanonicalCloseSession,
      });

      sessionsState.cardColumn = 3;
      const focusedSessionId = sessionsState.navList[sessionsState.sessionsFocusIndex]?.id;
      router.handleButton('A');
      expect(mockCloseConfirm.sessionId).toBe(focusedSessionId);

      const onConfirm = mockSetCloseConfirmCallback.mock.calls.at(-1)?.[0];
      expect(onConfirm).toEqual(expect.any(Function));
      if (focusedSessionId) onConfirm?.(focusedSessionId);
      expect(mockCanonicalCloseSession).toHaveBeenCalledWith(focusedSessionId);
    });

    it('D-pad moves dropdown focus and A selects the focused session state', async () => {
      sessionsState.stateDropdownSessionId = 's-dropdown-test';
      sessionsState.stateDropdownFocusIndex = 1;
      expect(sessions.handleSessionsScreenButton('DPadDown')).toBe(true);
      expect(sessionsState.stateDropdownFocusIndex).toBe(2);
      const result = sessions.handleSessionsScreenButton('A');

      expect(result).toBe(true);
      await flush();
      expect(mockSessionSetState).toHaveBeenCalledWith('s-dropdown-test', 'planning');
      expect(sessionsState.stateDropdownSessionId).toBeNull();
    });

    it.each([
      ['off', 0],
      ['on', 3],
      ['selected-only', 3],
    ])('migrates the old preview mode %s to %s lines on load, and saves only the new setting', async (mode, lines) => {
      // Prefs load once per module instance, so this needs a fresh one.
      vi.resetModules();
      const fresh = await getSessions();
      const freshState = await getSessionsState();
      fresh.setTerminalManagerGetter(() => createMockTerminalManager([]));
      mockConfigGetSessionGroupPrefs.mockResolvedValueOnce({ order: [], collapsed: [], sessionPreviewMode: mode });

      await loadAndFlush(fresh);
      expect(freshState.groupPrefs.sessionPreviewLines).toBe(lines);

      await fresh.toggleGroupCollapse('/projects/a');
      const saved = mockConfigSetSessionGroupPrefs.mock.calls.at(-1)?.[0];
      expect(saved).toMatchObject({ sessionPreviewLines: lines });
      expect(saved).not.toHaveProperty('sessionPreviewMode');
    });

    it('remembers collapsed factory managers across restarts, dropping sessions that are gone', async () => {
      vi.resetModules();
      const fresh = await getSessions();
      const { state: freshAppState } = await import('../renderer/state.js');
      const { useFactories } = await import('../renderer/stores/factories.js');
      fresh.setTerminalManagerGetter(() => createMockTerminalManager([]));
      mockConfigGetSessionGroupPrefs.mockResolvedValueOnce({ order: [], collapsed: [], collapsedMembers: ['fm-live', 'fm-gone'] });

      await loadAndFlush(fresh);
      expect(useFactories().collapsedIds).toEqual(['fm-live', 'fm-gone']);

      freshAppState.sessions = [{ id: 'fm-live', name: 'FM', cliType: 'claude-code', processId: 1 }, { id: 'sm', name: 'SM', cliType: 'claude-code', processId: 2 }];
      await fresh.toggleMemberCollapse('sm');
      expect(mockConfigSetSessionGroupPrefs.mock.calls.at(-1)?.[0].collapsedMembers).toEqual(['fm-live', 'sm']);
    });
  });

  // ==========================================================================
  // Gamepad rename mode (A=commit, B=cancel, D-pad=caret)
  // ==========================================================================

  describe('gamepad rename mode', () => {
    beforeEach(async () => {
      sessions.setTerminalManagerGetter(() => createMockTerminalManager([
        { id: 's-0', cliType: 'claude-code', name: 'Alpha' },
        { id: 's-1', cliType: 'copilot-cli', name: 'Bravo' },
      ]));
      await loadAndFlush(sessions);
      sessionsState.activeFocus = 'sessions';
      sessionsState.sessionsFocusIndex = 1; // first session card
    });

    function enterRenameMode(): void {
      sessionsState.editingSessionId = 's-0';
      sessionsState.renameDraft = 'Alpha';
      sessionsState.renameSelectionStart = 0;
      sessionsState.renameSelectionEnd = 'Alpha'.length;
    }

    it('A button commits rename when editing', async () => {
      enterRenameMode();
      sessionsState.renameDraft = 'NewName';
      const result = sessions.handleSessionsScreenButton('A');
      expect(result).toBe(true);
      await flush();
      expect((window as any).gamepadCli.sessionRename).toHaveBeenCalledWith('s-0', 'NewName');
    });

  });

});
