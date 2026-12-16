// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { state } from '../renderer/state.js';

const mockAdoptTerminal = vi.fn();
const mockSwitchTo = vi.fn();
const mockHas = vi.fn();
const mockGetSessionIds = vi.fn();
const mockGetSession = vi.fn();
const mockHydrateFromStore = vi.fn();
const mockDetachTerminal = vi.fn();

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
  TerminalManager: vi.fn(),
}));

vi.mock('../renderer/runtime/terminal-provider.js', () => ({
  setTerminalManager: vi.fn(),
  getTerminalManager: vi.fn(() => ({
    adoptTerminal: mockAdoptTerminal,
    detachTerminal: mockDetachTerminal,
    switchTo: mockSwitchTo,
    has: mockHas,
    getSessionIds: mockGetSessionIds,
    getManagedSessions: vi.fn(() => []),
    hydrateFromStore: mockHydrateFromStore,
    getSession: mockGetSession,
  })),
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
    refresh: vi.fn().mockResolvedValue(undefined),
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

describe('useAppBootstrap adoptReturnedSession', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.sessions = [];
    state.gridSessions.clear();

    mockHas.mockReturnValue(false);
    mockGetSessionIds.mockReturnValue([]);
    mockGetSession.mockReturnValue(undefined);
    mockHydrateFromStore.mockImplementation(async () => {
      return await (globalThis as typeof globalThis & { window: any }).window.sessionStore.load();
    });

    (globalThis as typeof globalThis & { window: any }).window = {
      sessionStore: {
        load: vi.fn().mockResolvedValue([
          {
            id: 'sess-1',
            name: 'Recovered Session',
            cliType: 'claude-code',
            processId: 123,
            workingDir: 'X:\\coding\\gamepad-cli-hub',
          },
        ]),
      },
      gamepadCli: {
        configGetSessionGroupPrefs: vi.fn().mockResolvedValue({
          order: [],
          collapsed: [],
          bookmarked: [],
        }),
        configGetCliTypes: vi.fn().mockResolvedValue(['claude-code']),
        configGetWorkingDirs: vi.fn().mockResolvedValue([]),
        draftList: vi.fn().mockResolvedValue([]),
        planStartableForDir: vi.fn().mockResolvedValue([]),
        planDoingForSession: vi.fn().mockResolvedValue([]),
        terminalAttach: vi.fn().mockResolvedValue({ success: true, replay: 'raw replay' }),
      },
    };
  });

  it('refreshes sessions and re-adopts a returned terminal from the main-process replay', async () => {
    state.gridSessions.add('sess-1');
    state.activeSessionId = 'sess-1';

    const mod = await import('../renderer/composables/useAppBootstrap.js');
    await mod.adoptReturnedSession('sess-1');

    expect(state.sessions.map(s => s.id)).toContain('sess-1');
    expect(state.gridSessions.has('sess-1')).toBe(false);
    expect(mockAdoptTerminal).toHaveBeenCalledWith(
      'sess-1',
      'claude-code',
      'X:\\coding\\gamepad-cli-hub',
      'Recovered Session',
      'raw replay',
    );
    expect(mockSwitchTo).toHaveBeenCalledWith('sess-1');
  });

  it('does not duplicate the terminal when it is already present locally', async () => {
    mockHas.mockReturnValue(true);
    state.activeSessionId = 'sess-1';

    const mod = await import('../renderer/composables/useAppBootstrap.js');
    await mod.adoptReturnedSession('sess-1');

    expect(mockAdoptTerminal).not.toHaveBeenCalled();
    expect(mockSwitchTo).toHaveBeenCalledWith('sess-1');
  });

  it('a session closed from the grid is gone, not missing: no warning, no terminal (E12a)', async () => {
    (globalThis as typeof globalThis & { window: any }).window.sessionStore.load.mockResolvedValue([]);
    state.gridSessions.add('closed-1');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const mod = await import('../renderer/composables/useAppBootstrap.js');
    await mod.adoptReturnedSession('closed-1');

    expect(warn).not.toHaveBeenCalled();
    expect(mockAdoptTerminal).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('keeps persisted sessions that are in a grid in the sidebar refresh even without a local terminal', async () => {
    (globalThis as typeof globalThis & { window: any }).window.sessionStore.load.mockResolvedValue([
      {
        id: 'snap-1',
        name: 'Snapped Session',
        cliType: 'claude-code',
        processId: 321,
        workingDir: 'X:\\coding\\gamepad-cli-hub',
        windowId: 777,
      },
    ]);

    const mod = await import('../renderer/composables/useAppBootstrap.js');
    await mod.refreshSessions();

    expect(state.sessions.map((s) => s.id)).toEqual(['snap-1']);
    expect(state.gridSessions.has('snap-1')).toBe(true);
  });
});

describe('useAppBootstrap applyGridSnapshot', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.sessions = [];
    state.activeSessionId = null;
    state.gridSessions.clear();
    state.gridNumbers.clear();
    mockHas.mockReturnValue(false);
    mockGetSessionIds.mockReturnValue([]);
    mockGetSession.mockReturnValue(undefined);
    mockHydrateFromStore.mockImplementation(async () => (globalThis as any).window.sessionStore.load());
    (globalThis as any).window = {
      sessionStore: { load: vi.fn().mockResolvedValue([{ id: 'a', name: 'A', cliType: 'claude-code', processId: 1, workingDir: 'X:\\w' }]) },
      gamepadCli: {
        configGetSessionGroupPrefs: vi.fn().mockResolvedValue({ order: [], collapsed: [], bookmarked: [] }),
        configGetCliTypes: vi.fn().mockResolvedValue(['claude-code']),
        configGetWorkingDirs: vi.fn().mockResolvedValue([]),
        draftList: vi.fn().mockResolvedValue([]),
        planStartableForDir: vi.fn().mockResolvedValue([]),
        planDoingForSession: vi.fn().mockResolvedValue([]),
        terminalAttach: vi.fn().mockResolvedValue({ success: true, replay: 'raw replay' }),
      },
    };
  });

  const snap = (sessionIds: string[], inMain: string[] = []) => ({ grids: [{ id: 2, name: 'Grid 2', sessionIds, inMain }] });

  it('gives up the xterm of a session newly placed in a grid, and records which grid', async () => {
    const mod = await import('../renderer/composables/useAppBootstrap.js');
    mod.applyGridSnapshot(snap(['a', 'b']));

    expect(mockDetachTerminal).toHaveBeenCalledWith('a', true);
    expect(mockDetachTerminal).toHaveBeenCalledWith('b', true);
    expect([...state.gridSessions].sort()).toEqual(['a', 'b']);
    expect(state.gridNumbers.get('a')).toBe(2);
  });

  it('does not detach a session twice when the same placement is announced again', async () => {
    const mod = await import('../renderer/composables/useAppBootstrap.js');
    mod.applyGridSnapshot(snap(['a']));
    mod.applyGridSnapshot(snap(['a']));
    expect(mockDetachTerminal).toHaveBeenCalledTimes(1);
  });

  it('a placeholder (in main) is not in a grid: the session returns and its terminal is rebuilt from the replay', async () => {
    const mod = await import('../renderer/composables/useAppBootstrap.js');
    const { whenReturned } = await import('../renderer/grid/grid-return.js');
    mod.applyGridSnapshot(snap(['a']));

    mod.applyGridSnapshot(snap(['a'], ['a']));
    await whenReturned('a');

    expect(state.gridSessions.has('a')).toBe(false);
    expect(mockAdoptTerminal).toHaveBeenCalledWith('a', 'claude-code', 'X:\\w', 'A', 'raw replay');
  });

  it('closing the grid returns every session but only switches to the one on screen', async () => {
    const mod = await import('../renderer/composables/useAppBootstrap.js');
    const { whenReturned } = await import('../renderer/grid/grid-return.js');
    state.activeSessionId = 'a';
    mod.applyGridSnapshot(snap(['a']));

    mod.applyGridSnapshot({ grids: [] });
    await whenReturned('a');

    expect(mockSwitchTo).toHaveBeenCalledWith('a');
  });

  it('a session returned to a main window with nothing on screen becomes the active one', async () => {
    const mod = await import('../renderer/composables/useAppBootstrap.js');
    const { whenReturned } = await import('../renderer/grid/grid-return.js');
    state.activeSessionId = null;
    mod.applyGridSnapshot(snap(['a']));

    mod.applyGridSnapshot({ grids: [] });
    await whenReturned('a');

    expect(mockSwitchTo).toHaveBeenCalledWith('a');
  });

  it('a returned session that is not the active one is adopted without stealing the terminal pane', async () => {
    const mod = await import('../renderer/composables/useAppBootstrap.js');
    const { whenReturned } = await import('../renderer/grid/grid-return.js');
    state.activeSessionId = 'other';
    mod.applyGridSnapshot(snap(['a']));

    mod.applyGridSnapshot({ grids: [] });
    await whenReturned('a');

    expect(mockAdoptTerminal).toHaveBeenCalled();
    expect(mockSwitchTo).not.toHaveBeenCalled();
  });

  // Main writes a session's windowId BEFORE it announces the placement, and the
  // session:updated listener mirrors windowId into gridSessions. The snapshot must
  // still see the move, so it diffs against its own last placement.
  it('still detaches a session whose windowId already put it in gridSessions', async () => {
    const mod = await import('../renderer/composables/useAppBootstrap.js');
    state.gridSessions.add('a');

    mod.applyGridSnapshot(snap(['a']));

    expect(mockDetachTerminal).toHaveBeenCalledWith('a', true);
  });

  it('still adopts a returning session whose windowId was already cleared from gridSessions', async () => {
    const mod = await import('../renderer/composables/useAppBootstrap.js');
    const { whenReturned } = await import('../renderer/grid/grid-return.js');
    mod.applyGridSnapshot(snap(['a']));
    state.gridSessions.delete('a');

    mod.applyGridSnapshot({ grids: [] });
    await whenReturned('a');

    expect(mockAdoptTerminal).toHaveBeenCalled();
  });
});
