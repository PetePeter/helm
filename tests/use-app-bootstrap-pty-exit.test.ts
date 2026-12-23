// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
import { state } from '../renderer/state.js';

const mockSetTerminalManager = vi.fn();
const mockRefreshChipBar = vi.fn().mockResolvedValue(undefined);

let currentLocalSessions = new Map<string, { cliType: string; name: string; cwd?: string; title?: string }>();
let persistedSessions: Array<any> = [];
let ptyExitHandler: ((sessionId: string, exitCode: number) => void) | null = null;
let sessionRemovedHandler: ((sessionId: string) => void) | null = null;

const mockTerminalManager = {
  getOutputBuffer: vi.fn(() => ({ clear: vi.fn(), append: vi.fn() })),
  setOnEmpty: vi.fn(),
  setOnSwitch: vi.fn(),
  setVisibleOrderProvider: vi.fn(),
  setOnListOutdated: vi.fn(),
  setOnTitleChange: vi.fn(),
  getActiveSessionId: vi.fn(() => null),
  getSessionIds: vi.fn(() => Array.from(currentLocalSessions.keys())),
  getManagedSessions: vi.fn(() => []),
  hydrateFromStore: vi.fn(() => Promise.resolve([...persistedSessions])),
  getSession: vi.fn((id: string) => {
    const session = currentLocalSessions.get(id);
    return session ? { sessionId: id, ...session } : undefined;
  }),
  hasTerminal: vi.fn((id: string) => currentLocalSessions.has(id)),
  has: vi.fn((id: string) => currentLocalSessions.has(id)),
  detachTerminal: vi.fn((id: string) => {
    currentLocalSessions.delete(id);
  }),
  fitActive: vi.fn(),
  deselect: vi.fn(),
  switchTo: vi.fn(),
  adoptTerminal: vi.fn(),
  dispose: vi.fn(),
};

vi.mock('../renderer/bindings.js', () => ({
  initConfigCache: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../renderer/gamepad.js', () => ({
  browserGamepad: {
    start: vi.fn(),
    stop: vi.fn(),
    onButton: vi.fn(() => () => {}),
    onRelease: vi.fn(() => () => {}),
    getCount: vi.fn(() => 0),
    setRepeatConfig: vi.fn(),
  },
}));

vi.mock('../renderer/terminal/terminal-manager.js', () => ({
  TerminalManager: vi.fn(function MockTerminalManager() {
    return mockTerminalManager;
  }),
}));

vi.mock('../renderer/runtime/terminal-provider.js', () => ({
  setTerminalManager: mockSetTerminalManager,
  getTerminalManager: vi.fn(() => mockTerminalManager),
}));

vi.mock('../renderer/paste-handler.js', () => ({
  setupKeyboardRelay: vi.fn(),
}));

vi.mock('../renderer/tab-cycling.js', () => ({
  resolveNextTerminalId: vi.fn(() => null),
}));

vi.mock('../renderer/sort-logic.js', () => ({
  sortSessions: vi.fn((sessions: unknown[]) => sessions),
}));

vi.mock('../renderer/session-groups.js', () => ({
  groupSessionsByDirectory: vi.fn(() => []),
  buildSessionGroups: vi.fn(() => []),
  buildFlatNavList: vi.fn(() => []),
  filterVisibleSessions: (sessions: Array<{ id: string; hidden?: boolean }>, activeSessionId: string | null, showHidden: boolean) =>
    sessions.filter(session => showHidden || !session.hidden || session.id === activeSessionId),
  findNavIndexBySessionId: vi.fn(() => 0),
}));


vi.mock('../renderer/plans/plan-screen.js', () => ({
  setPlanScreenFitCallback: vi.fn(),
  setPlanScreenCloseCallback: vi.fn(),
  refreshCanvasIfVisible: vi.fn().mockResolvedValue(undefined),
  setPlanScreenOpenCallback: vi.fn(),
}));

vi.mock('../renderer/screens/sessions-spawn.js', () => ({
  setTerminalManagerGetter: vi.fn(),
}));

vi.mock('../renderer/screens/sessions.js', () => ({
  updateSessionsFocus: vi.fn(),
  getTabCycleSessionIds: vi.fn(() => []),
}));

vi.mock('../renderer/stores/item-editor-registry.js', () => ({
  initItemEditor: vi.fn(),
}));

vi.mock('../renderer/screens/sessions-plans.js', () => ({
  refreshPlanBadges: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../renderer/stores/chip-bar.js', () => ({
  useChipBarStore: () => ({
    refresh: mockRefreshChipBar,
    clear: vi.fn(),
  }),
}));

vi.mock('../renderer/stores/navigation.js', () => ({
  useNavigationStore: () => ({
    activateSession: vi.fn(),
    syncSidebarToSession: vi.fn(),
    onNavListRebuilt: vi.fn(),
    navigateToSession: vi.fn(),
  }),
}));

describe('useAppBootstrap PTY exit cleanup', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    state.sessions = [];
    state.activeSessionId = null;
    state.sessionStates.clear();
    state.sessionActivityLevels.clear();
    state.lastOutputTimes.clear();
    state.planCodingCounts.clear();
    state.planStartableCounts.clear();
    state.workingPlanLabels.clear();
    state.workingPlanTooltips.clear();
    state.pendingSchedules.clear();
    state.gridSessions.clear();

    currentLocalSessions = new Map([
      ['sess-1', { cliType: 'claude-code', name: 'Sess 1', cwd: '/repo', title: 'Sess 1' }],
    ]);
    persistedSessions = [
      { id: 'sess-1', name: 'Sess 1', cliType: 'claude-code', processId: 123, workingDir: '/repo' },
    ];
    ptyExitHandler = null;

    (globalThis as typeof globalThis & { window: any }).window = {
      sessionStore: {
        load: vi.fn(() => Promise.resolve([...persistedSessions])),
      },
      gamepadCli: {
        configGetAll: vi.fn().mockResolvedValue({}),
        configGetCliTypes: vi.fn().mockResolvedValue(['claude-code']),
        configGetWorkingDirs: vi.fn().mockResolvedValue([]),
        configGetSessionGroupPrefs: vi.fn().mockResolvedValue({
          order: [],
          collapsed: [],
          bookmarked: [],
        }),
        configGetSpawnCommand: vi.fn().mockResolvedValue({ command: 'claude', args: [] }),
        configGetEscProtectionEnabled: vi.fn().mockResolvedValue(true),
        draftList: vi.fn().mockResolvedValue([]),
        planStartableForDir: vi.fn().mockResolvedValue([]),
        planDoingForSession: vi.fn().mockResolvedValue([]),
        profileGetActive: vi.fn().mockResolvedValue('default'),
        onPtyActivityChange: vi.fn(),
        onNotificationClick: vi.fn(),
        onSessionSpawned: vi.fn(),
        onPlanChanged: vi.fn(),
        onPatternScheduleCreated: vi.fn(),
        onPatternScheduleFired: vi.fn(),
        onPatternScheduleCancelled: vi.fn(),
        onPtyExit: vi.fn((cb: (sessionId: string, exitCode: number) => void) => {
          ptyExitHandler = cb;
          return vi.fn();
        }),
        onSessionRemoved: vi.fn((cb: (sessionId: string) => void) => {
          sessionRemovedHandler = cb;
          return vi.fn();
        }),
      },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('drops the local terminal and removes the stale sidebar row after PTY exit', async () => {
    const mod = await import('../renderer/composables/useAppBootstrap.js');
    const container = document.createElement('div');

    await mod.bootstrap({
      terminalContainer: container,
      handleButton: vi.fn(),
      handleRelease: vi.fn(),
    });

    expect(state.sessions.map((session) => session.id)).toContain('sess-1');

    persistedSessions = [];
    ptyExitHandler?.('sess-1', 0);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);

    expect(mockTerminalManager.detachTerminal).toHaveBeenCalledWith('sess-1');
    expect(state.sessions.map((session) => session.id)).not.toContain('sess-1');

    mod.teardown();
  });

  it('drops the row when main removes the session with no PTY exit reaching the renderer (MCP close)', async () => {
    const mod = await import('../renderer/composables/useAppBootstrap.js');
    await mod.bootstrap({
      terminalContainer: document.createElement('div'),
      handleButton: vi.fn(),
      handleRelease: vi.fn(),
    });
    expect(state.sessions.map((session) => session.id)).toContain('sess-1');

    persistedSessions = [];
    sessionRemovedHandler?.('sess-1');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);

    expect(mockTerminalManager.detachTerminal).toHaveBeenCalledWith('sess-1');
    expect(state.sessions.map((session) => session.id)).not.toContain('sess-1');

    mod.teardown();
  });

  describe('late pushes', () => {
    const at = (gridIds: string[]) => ({ grids: [{ id: 9, name: 'Grid', sessionIds: gridIds, inMain: [] }] });
    const row = (id: string, extra = {}) => ({ id, name: id, cliType: 'claude-code', processId: 1, workingDir: '/repo', ...extra });
    let push: Record<string, (...args: any[]) => void>;
    let api: any;
    let status: { late: boolean; period: number };
    let mod: typeof import('../renderer/composables/useAppBootstrap.js');

    beforeEach(async () => {
      push = {};
      status = { late: false, period: 0 };
      api = (globalThis as unknown as { window: any }).window.gamepadCli;
      for (const name of ['onPushHeartbeat', 'onGridChanged', 'onSessionUpdated', 'onPtyActivityChange']) {
        api[name] = vi.fn((cb: (...args: any[]) => void) => { push[name] = cb; return () => { delete push[name]; }; });
      }
      api.pushHeartbeatConfirm = vi.fn().mockResolvedValue(undefined);
      api.pushHeartbeatStatus = vi.fn(async () => status);
      api.gridGetSnapshot = vi.fn().mockResolvedValue({ grids: [] });
      state.gridNumbers.clear();
      mod = await import('../renderer/composables/useAppBootstrap.js');
      await mod.bootstrap({ terminalContainer: document.createElement('div'), handleButton: vi.fn(), handleRelease: vi.fn() });
    });
    afterEach(() => { mod.teardown(); vi.restoreAllMocks(); });

    it('follows main by call while pushes are late, and stops on teardown', async () => {
      push.onPushHeartbeat(12345);
      expect(api.pushHeartbeatConfirm).toHaveBeenCalledWith(12345);

      // Main changed, and no push says so.
      persistedSessions = [row('sess-2', { activityLevel: 'active' })];
      await vi.advanceTimersByTimeAsync(60_000);
      expect(state.sessions.map(session => session.id)).toEqual(['sess-1']);

      status = { late: true, period: 1 };
      await vi.advanceTimersByTimeAsync(60_000);
      expect(state.sessions.map(session => session.id)).toEqual(['sess-2']);
      expect(state.sessionActivityLevels.get('sess-2')).toBe('active');

      mod.teardown();
      const calls = api.pushHeartbeatStatus.mock.calls.length;
      await vi.advanceTimersByTimeAsync(300_000);
      expect(api.pushHeartbeatStatus.mock.calls.length).toBe(calls);
      expect(push.onPushHeartbeat).toBeUndefined();
    });

    it('does not let an old push undo what was fetched, and trusts pushes again after recovery', async () => {
      persistedSessions = [row('sess-1', { activityLevel: 'active' })];
      status = { late: true, period: 1 };
      await vi.advanceTimersByTimeAsync(60_000);
      mockTerminalManager.detachTerminal.mockClear();

      push.onGridChanged(at(['sess-1']));
      push.onSessionUpdated(row('sess-1', { name: 'old name', activityLevel: 'idle' }));
      push.onPtyActivityChange({ sessionId: 'sess-1', level: 'idle' });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(state.gridNumbers.has('sess-1')).toBe(false);
      expect(mockTerminalManager.detachTerminal).not.toHaveBeenCalled();
      expect(state.sessions[0].name).toBe('Sess 1');
      expect(state.sessionActivityLevels.get('sess-1')).toBe('active');

      // The push is still a sign to look again.
      api.gridGetSnapshot.mockResolvedValue(at(['sess-1']));
      push.onGridChanged({ grids: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(state.gridNumbers.get('sess-1')).toBe(9);

      status = { late: false, period: 1 };
      await vi.advanceTimersByTimeAsync(120_000);
      push.onPtyActivityChange({ sessionId: 'sess-1', level: 'inactive' });
      push.onGridChanged({ grids: [] });
      expect(state.sessionActivityLevels.get('sess-1')).toBe('inactive');
      expect(state.gridNumbers.has('sess-1')).toBe(false);
    });

    it('keeps newer activity that arrives during the last fetch', async () => {
      persistedSessions = [row('sess-1', { activityLevel: 'active' })];
      let release: () => void = () => {};
      api.configGetWorkingDirs.mockImplementation(() => new Promise(resolve => { release = () => resolve([]); }));
      status = { late: false, period: 1 };
      await vi.advanceTimersByTimeAsync(30_000);
      push.onPtyActivityChange({ sessionId: 'sess-1', level: 'inactive' });
      release();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(state.sessionActivityLevels.get('sess-1')).toBe('inactive');
    });

    it('leaves the sidebar focus on the row the user moved to', async () => {
      const { buildFlatNavList } = await import('../renderer/session-groups.js');
      const { sessionsState } = await import('../renderer/screens/sessions-state.js');
      const order = (...ids: string[]) => ids.map(id => ({ type: 'session-card', id }));
      vi.mocked(buildFlatNavList).mockReturnValue(order('sess-1', 'sess-2') as never);
      persistedSessions = [row('sess-1'), row('sess-2')];
      state.activeSessionId = 'sess-1';
      await mod.refreshSessions();
      expect(sessionsState.sessionsFocusIndex).toBe(0);
      sessionsState.sessionsFocusIndex = 1;

      vi.mocked(buildFlatNavList).mockReturnValue(order('sess-1', 'sess-3', 'sess-2') as never);
      persistedSessions = [row('sess-1'), row('sess-3'), row('sess-2')];
      status = { late: true, period: 1 };
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sessionsState.navList).toHaveLength(3);
      expect(sessionsState.navList[sessionsState.sessionsFocusIndex].id).toBe('sess-2');
      vi.mocked(buildFlatNavList).mockReturnValue([]);
    });

    it('still fetches the grids when the session list keeps failing', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      api.configGetSessionGroupPrefs = vi.fn(() => new Promise(() => {}));
      api.gridGetSnapshot.mockResolvedValue(at(['sess-1']));
      status = { late: true, period: 1 };
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      expect(state.gridNumbers.get('sess-1')).toBe(9);
    });
  });
});
