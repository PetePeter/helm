/**
 * Sessions plans grid — navigation zone below spawn grid.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks — declared BEFORE vi.mock() calls so hoisted references resolve
// ---------------------------------------------------------------------------

const mockConfigGetWorkingDirs = vi.fn<() => Promise<any[]>>().mockResolvedValue([]);
const mockPlanStartableForDir = vi.fn<(dir: string) => Promise<any[]>>().mockResolvedValue([]);
const mockPlanList = vi.fn<(dir: string) => Promise<any[]>>().mockResolvedValue([]);
let planChangedHandler: ((dirPath: string) => void) | null = null;
const mockShowPlanScreen = vi.fn();
const mockOpenPlan = vi.fn();

const mockLogEvent = vi.fn();
const mockGetCliDisplayName = vi.fn((type: string) => type || 'Unknown');

vi.mock('../renderer/utils.js', () => {
  const dirMap: Record<string, string> = {
    DPadUp: 'up',
    DPadDown: 'down',
    DPadLeft: 'left',
    DPadRight: 'right',
  };
  return {
    logEvent: mockLogEvent,
    getCliDisplayName: mockGetCliDisplayName,
    toDirection: (button: string) => dirMap[button] ?? null,
  };
});

vi.mock('../renderer/modals/close-confirm.js', () => ({
  showCloseConfirm: vi.fn(),
}));

vi.mock('../renderer/plans/plan-screen.js', () => ({
  showPlanScreen: mockShowPlanScreen,
}));

vi.mock('../renderer/stores/navigation.js', () => ({
  useNavigationStore: () => ({
    openPlan: mockOpenPlan,
    onNavListRebuilt: vi.fn(),
  }),
}));

// ---------------------------------------------------------------------------
// State mock for refreshPlanBadges tests
// ---------------------------------------------------------------------------

const mockState = {
  sessions: [],
  activeSessionId: null,
  planDirStartableCounts: new Map<string, number>(),
  planDirCodingCounts: new Map<string, number>(),
  planDirBlockedCounts: new Map<string, number>(),
  planDirReviewCounts: new Map<string, number>(),
  planDirPlanningCounts: new Map<string, number>(),
  planDirSuggestedCounts: new Map<string, number>(),
};

vi.mock('../renderer/state.js', () => ({
  state: mockState,
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildDom(): void {
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = vi.fn();
  }

  document.body.innerHTML = `
    <section id="screen-sessions" class="screen screen--active">
      <div class="sessions-list" id="sessionsList"></div>
      <div id="sessionsEmpty" style="display:none">
        No active sessions
      </div>
      <div class="spawn-section">
        <h3 class="section-label">Quick Spawn</h3>
        <div class="spawn-grid" id="spawnGrid"></div>
      </div>
      <div id="plansGridSection" class="spawn-section">
        <div class="section-label">Project Planner</div>
        <div id="plansGrid" class="spawn-grid"></div>
      </div>
    </section>
    <div id="mainArea">
      <div id="terminalContainer"></div>
    </div>
    <div id="panelSplitter"></div>
    <p id="statusTotalSessions">0</p>
    <p id="statusActiveSessions">0</p>
  `;
}

async function getSessionsState() {
  return (await import('../renderer/screens/sessions-state.js')).sessionsState;
}

async function getPlans() {
  return await import('../renderer/screens/sessions-plans.js');
}

async function getSessions() {
  return await import('../renderer/screens/sessions.js');
}

/** Flush the microtask queue so async fire-and-forget calls complete. */
async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(0);
}

// ---------------------------------------------------------------------------
// Test Suite
// ---------------------------------------------------------------------------

describe('Sessions Plans Grid', () => {
  let sessionsState: Awaited<ReturnType<typeof getSessionsState>>;
  let plans: Awaited<ReturnType<typeof getPlans>>;
  let sessions: Awaited<ReturnType<typeof getSessions>>;

  const testDirs = [
    { name: 'project-a', path: '/projects/a' },
    { name: 'project-b', path: '/projects/b' },
    { name: 'project-c', path: '/projects/c' },
    { name: 'project-d', path: '/projects/d' },
  ];

  beforeEach(async () => {
    vi.useFakeTimers();
    buildDom();

    (window as any).sessionStore = {
      load: vi.fn().mockResolvedValue([]),
    };
    (window as any).gamepadCli = {
      sessionSetActive: vi.fn().mockResolvedValue(undefined),
      sessionClose: vi.fn().mockResolvedValue({ success: true }),
      sessionRename: vi.fn().mockResolvedValue({ success: true }),
      configGetCliTypes: vi.fn().mockResolvedValue(['claude-code']),
      configGetWorkingDirs: mockConfigGetWorkingDirs,
      configGetSpawnCommand: vi.fn().mockResolvedValue({ command: 'claude', args: [] }),
      configGetSessionGroupPrefs: vi.fn().mockResolvedValue({ order: [], collapsed: [] }),
      configSetSessionGroupPrefs: vi.fn().mockResolvedValue({ success: true }),
      configGetSortPrefs: vi.fn().mockResolvedValue({ field: 'state', direction: 'asc' }),
      configSetSortPrefs: vi.fn().mockResolvedValue(undefined),
      planStartableForDir: mockPlanStartableForDir,
      planList: mockPlanList,
      onPlanChanged: vi.fn((callback: (dirPath: string) => void) => {
        planChangedHandler = callback;
        return vi.fn();
      }),
    };

    mockConfigGetWorkingDirs.mockResolvedValue(testDirs);
    mockPlanStartableForDir.mockResolvedValue([]);
    mockPlanList.mockResolvedValue([]);
    planChangedHandler = null;

    sessionsState = await getSessionsState();
    plans = await getPlans();
    sessions = await getSessions();

    // Set up terminal manager so loadSessions works
    sessions.setTerminalManagerGetter(() => ({
      getSessionIds: () => [],
      getSession: () => undefined,
      getActiveSessionId: () => null,
      hasTerminal: () => false,
      switchTo: vi.fn(),
      focusActive: vi.fn(),
      fitActive: vi.fn(),
      createTerminal: vi.fn().mockResolvedValue(true),
      destroyTerminal: vi.fn(),
      renameSession: vi.fn(),
    }) as any);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    sessions.setTerminalManagerGetter(null as any);
    Object.assign(sessionsState, {
      activeFocus: 'sessions',
      sessionsFocusIndex: 0,
      spawnFocusIndex: 0,
      cardColumn: 0,
      cliTypes: [],
      directories: [],
      editingSessionId: null,
      // navList/groups derive from state.sessions — nothing to reset here.
      groupPrefs: { order: [], collapsed: [], bookmarked: [] },
      plansFocusIndex: 0,
    });
    document.body.innerHTML = '';
  });

  // ==========================================================================
  // D-pad navigation
  // ==========================================================================

  // ==========================================================================
  // Button actions
  // ==========================================================================

  describe('handlePlansZoneButton', () => {
    beforeEach(() => {
      sessionsState.directories = testDirs;
      sessionsState.activeFocus = 'plans';
      sessionsState.plansFocusIndex = 0;
    });

    it('A button opens the canonical folder for a project group', async () => {
      sessionsState.directories = [
        { name: 'repo app', path: '/repo/app', projectId: 'p1', projectName: 'Repo' },
        { name: 'repo', path: '/repo', projectId: 'p1', projectName: 'Repo', isCanonical: true },
      ];

      const consumed = plans.handlePlansZoneButton('A');
      expect(consumed).toBe(true);
      await flush();
      expect(mockOpenPlan).toHaveBeenCalledWith('/repo');
    });
  });

  // ==========================================================================
  // Focus update
  // ==========================================================================

  // ==========================================================================
  // Integration: spawn zone D-pad Down → plans zone
  // ==========================================================================

  // ==========================================================================
  // refreshPlanBadges — reactive state updates
  // ==========================================================================
});
