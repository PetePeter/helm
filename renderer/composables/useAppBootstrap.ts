/**
 * App bootstrap composable — replaces the init() sequence from legacy main.ts.
 *
 * Handles all framework-agnostic startup: config warming, IPC listener setup,
 * terminal manager creation, session loading, and auto-resume. Vue components
 * react to state changes automatically via the reactive() singletons.
 */

import { watch } from 'vue';
import { state, type Session } from '../state.js';
import { sessionsState } from '../screens/sessions-state.js';
import { setSessionCwdResolver } from '../stores/sessions-screen.js';
import { initConfigCache } from '../bindings.js';
import { setupGamepad, teardownGamepad } from './useGamepadBootstrap.js';
import { loadRepeatConfig } from './useGamepadRepeatConfig.js';
import { gatePadForMain, setPadFocusedGridId } from '../grid/pad-focus.js';
import { startTimerRefresh, stopTimerRefresh } from './useTimerRefresh.js';
import { useFlashAttention } from './useFlashAttention.js';
import { checkForAppUpdate } from './useUpdateCheck.js';
import { watchPushes, withinLimit, type PushWatch } from './usePushWatch.js';
import { TerminalManager } from '../terminal/terminal-manager.js';
import { formatElapsed } from '../../src/utils/time-parser.js';
import { setTerminalManager, getTerminalManager } from '../runtime/terminal-provider.js';
import { resolveNextTerminalId } from '../tab-cycling.js';
import { sortSessions, type SessionSortField, type SortDirection } from '../sort-logic.js';
import { findNavIndexBySessionId } from '../session-groups.js';
import { BUILTIN_SHELL_CLI_TYPE } from '../../src/types/session.js';
import type { GridSnapshot } from '../../src/types/grid.js';
import { useFactories } from '../stores/factories.js';
import { trackReturn } from '../grid/grid-return.js';

// Side-effect imports — modules that call registerView() at top level
import '../plans/plan-screen.js';
import '../screens/sessions-spawn.js';
import { setTerminalManagerGetter as setSpawnTerminalManagerGetter } from '../screens/sessions-spawn.js';
import { getTabCycleSessionIds } from '../screens/sessions.js';
import {
  artifactsClient,
  configClient,
  eventsClient,
  gridClient,
  plansClient,
  projectsClient,
  sessionsClient,
  terminalClient,
} from '../ipc/clients.js';

// Plan screen setup functions
import {
  setPlanScreenFitCallback, setPlanScreenCloseCallback,
  refreshCanvasIfVisible,
} from '../plans/plan-screen.js';

import { refreshPlanBadges } from '../screens/sessions-plans.js';
import { useChipBarStore } from '../stores/chip-bar.js';
import { useNavigationStore } from '../stores/navigation.js';
import { refreshProjects, type RendererProjectRecord } from '../projects-sync.js';
import { normalizeCmdInput } from '../utils/shell-command.js';
import { hasCaseInsensitivePaths } from '../utils/platform.js';
import { createKeyedBatcher } from '../utils/keyed-batcher.js';
import { resolveSessionPreviewLines, resolveSessionPreviewMinWidth } from '../session-preview-lines.js';

/** Window over which session:updated row replacements are coalesced. */
const SESSION_UPDATE_BATCH_MS = 50;

/** Wait before re-reading an outdated session list; doubles while it stays outdated. */
const LIST_FOLLOW_UP_MS = 50;
const LIST_FOLLOW_UP_MAX_MS = 5_000;

export { startTimerRefresh, stopTimerRefresh } from './useTimerRefresh.js';
// The project mirror is shared with the pop-out shell, which cannot import this
// module; re-exported here so existing bootstrap callers keep one import site.
export { refreshProjects };

// Sort preferences (module-level state to match legacy behaviour)
let sortField: SessionSortField = 'name';
let sortDirection: SortDirection = 'asc';

export function getSortField(): SessionSortField { return sortField; }
export function getSortDirection(): SortDirection { return sortDirection; }
export function setSortField(f: SessionSortField): void { sortField = f; }
export function setSortDirection(d: SortDirection): void { sortDirection = d; }

// ============================================================================
// Helpers
// ============================================================================

function getSessionState(sessionId: string): string {
  return state.sessionStates.get(sessionId) || 'idle';
}

function getSessionActivity(sessionId: string): string {
  return state.sessionActivityLevels.get(sessionId) ?? 'idle';
}

function getPersistedSessionCwd(sessionId: string): string {
  return state.sessions.find(session => session.id === sessionId)?.workingDir || '';
}

function getSessionCwd(sessionId: string): string {
  const tm = getTerminalManager();
  const terminalSession = tm?.getSession(sessionId);
  if (terminalSession?.cwd) return terminalSession.cwd;
  return getPersistedSessionCwd(sessionId);
}

function pathsMatch(a: string, b: string): boolean {
  if (hasCaseInsensitivePaths()) {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}

function findProjectForPath(dirPath?: string): RendererProjectRecord | undefined {
  if (!dirPath) return undefined;
  return state.projects.find(project =>
    pathsMatch(project.canonicalPath, dirPath)
    || (project.alternatePaths ?? []).some(alt => pathsMatch(alt, dirPath)));
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function logEvent(event: string): void {
  const now = new Date();
  const time = now.toLocaleTimeString('en-US', { hour12: false });
  state.eventLog.unshift({ time, event });
  if (state.eventLog.length > 50) state.eventLog.pop();
}

// ============================================================================
// Session data loading (data-only, no DOM manipulation)
// ============================================================================

let stopNavListWatch: (() => void) | null = null;

/**
 * Restore sidebar focus whenever the derived nav list changes shape.
 *
 * navList is a derivation now, so a rebuild can happen without any call site
 * knowing — this watcher is the single place focus is re-anchored, replacing
 * the hand-placed onNavListRebuilt() calls that each rebuild site used to own.
 */
export function watchNavListRebuild(
  onRebuilt: () => void = () => useNavigationStore().onNavListRebuilt(),
): () => void {
  // Keyed on the nav item sequence, not the array: the derivation produces a
  // fresh array on every session field change, and focus only moves when the
  // order or membership of the list actually changes. A huddle's workers are
  // part of it: the focus must know who is left when the huddle ends.
  return watch(
    () => sessionsState.navList.map(item => `${item.type}:${item.id}:${item.sessionIds?.join(',') ?? ''}`).join('|'),
    () => {
      try { onRebuilt(); } catch { /* store may not be initialized yet */ }
    },
  );
}

let listFollowUpTimer: ReturnType<typeof setTimeout> | null = null;
let listFollowUpDelay = LIST_FOLLOW_UP_MS;

/**
 * Keep one refresh pending until main's current list has been applied. Without
 * it, a row of a session main no longer has would stay until something else
 * happened to refresh the list.
 */
function scheduleListFollowUp(): void {
  if (listFollowUpTimer) return;
  listFollowUpTimer = setTimeout(async () => {
    listFollowUpTimer = null;
    listFollowUpDelay = Math.min(listFollowUpDelay * 2, LIST_FOLLOW_UP_MAX_MS);
    try {
      await refreshSessions({ keepFocus: true });
    } catch (e) { console.error('[Bootstrap] Follow-up session refresh failed:', e); }
    if (getTerminalManager()?.isListCurrent()) listFollowUpDelay = LIST_FOLLOW_UP_MS;
  }, listFollowUpDelay);
}

function cancelListFollowUp(): void {
  if (listFollowUpTimer) clearTimeout(listFollowUpTimer);
  listFollowUpTimer = null;
  listFollowUpDelay = LIST_FOLLOW_UP_MS;
}

/** `keepFocus`: a background refresh, which must not move the sidebar focus back to the active session. */
export async function refreshSessions({ keepFocus = false }: { keepFocus?: boolean } = {}): Promise<void> {
  // The factory tree claims its members' rows, so it must be as fresh as the list.
  useFactories().refreshIfFollowing();

  await initGroupPrefs();

  const nextSessions: Session[] = [];
  await refreshProjects();

  const tm = getTerminalManager();
  const manager = tm as (TerminalManager & {
    getManagedSessions?: () => Session[];
    hydrateFromStore?: () => Promise<Session[]>;
  }) | null;
  let managedSessions = manager?.getManagedSessions?.() ?? [];
  try {
    managedSessions = manager?.hydrateFromStore ? await manager.hydrateFromStore() : managedSessions;
  } catch (e) {
    console.error('[Bootstrap] Failed to hydrate terminal sessions:', e);
    // Re-read: sessions may have left while the failed call was out.
    managedSessions = manager?.getManagedSessions?.() ?? managedSessions;
  }

  for (const managed of managedSessions) {
    // Subagents are the parent's business: they show as its 🔥 count, not as rows.
    if (managed.subagentOf) continue;
    const terminalSession = tm?.getSession(managed.id);
    const workingDir = terminalSession?.cwd || managed.workingDir || '';
    const resolvedProject = managed.projectPath ? undefined : findProjectForPath(workingDir);
    // Spread, never an allow-list: a field-by-field copy silently dropped each
    // new session field (lock, mission, role, chat-pane flags) on every refresh.
    // Only the fields the live terminal or the project lookup refine are listed.
    nextSessions.push({
      ...managed,
      name: terminalSession?.name || managed.name || managed.cliType,
      cliType: terminalSession?.cliType || managed.cliType,
      processId: managed.processId ?? 0,
      workingDir,
      projectId: managed.projectId || resolvedProject?.id,
      projectPath: managed.projectPath || resolvedProject?.canonicalPath,
      title: terminalSession?.title || managed.title,
    });

    const displayState = managed.state;
    if (displayState) {
      state.sessionStates.set(managed.id, displayState);
    } else if (!state.sessionStates.has(managed.id)) {
      state.sessionStates.set(managed.id, 'idle');
    }

    if (!state.sessionActivityLevels.has(managed.id)) {
      state.sessionActivityLevels.set(managed.id, 'idle');
    }
  }

  // Grid tracking: a session whose PTY a grid window holds carries that window's id
  state.gridSessions.clear();
  for (const session of nextSessions) {
    if (session.windowId !== undefined) {
      state.gridSessions.add(session.id);
    }
  }

  const focused = keepFocus ? sessionsState.navList[sessionsState.sessionsFocusIndex] : undefined;
  state.sessions = sortSessions(
    nextSessions, sortField, sortDirection, getSessionState, getSessionCwd, getSessionActivity,
  );
  if (focused) {
    const index = sessionsState.navList.findIndex(item => item.type === focused.type && item.id === focused.id);
    if (index >= 0) sessionsState.sessionsFocusIndex = index;
  }

  // groups/navList derive from state.sessions — see stores/sessions-screen.ts.

  try {
    sessionsState.cliTypes = await configClient.configGetCliTypes();
  } catch (e) { console.error('[Bootstrap] Failed to load CLI types:', e); }

  try {
    sessionsState.directories = (await configClient.configGetWorkingDirs()) || [];
  } catch (e) { console.error('[Bootstrap] Failed to load directories:', e); }

  // Clamp focus indices
  const activeIdx = state.activeSessionId && !keepFocus
    ? findNavIndexBySessionId(sessionsState.navList, state.activeSessionId) : -1;
  sessionsState.sessionsFocusIndex = activeIdx >= 0
    ? activeIdx
    : clamp(sessionsState.sessionsFocusIndex, 0, Math.max(0, sessionsState.navList.length - 1));
  sessionsState.spawnFocusIndex = clamp(
    sessionsState.spawnFocusIndex, 0, Math.max(0, sessionsState.cliTypes.length - 1),
  );

  // Refresh draft counts
  await refreshArtifactCounts();
  await refreshPlanCounts();
}

/** Refresh the per-session artifact-count cache that drives the card badges. */
async function refreshArtifactCounts(): Promise<void> {
  if (!artifactsClient.artifactCounts) return;
  try {
    const counts = await artifactsClient.artifactCounts();
    state.artifactCounts.clear();
    for (const [sessionId, n] of Object.entries(counts)) {
      if (n > 0) state.artifactCounts.set(sessionId, n);
    }
  } catch { /* ignore */ }
}

async function refreshPlanCounts(): Promise<void> {
  if (!plansClient.planStartableForDir) return;
  state.planCodingCounts.clear();
  state.planStartableCounts.clear();
  state.planDirStartableCounts.clear();
  state.planDirCodingCounts.clear();
  state.planDirBlockedCounts.clear();
  state.planDirReviewCounts.clear();
  state.planDirPlanningCounts.clear();
  state.planDirSuggestedCounts.clear();

  const countedDirs = new Map<string, number>();

  for (const session of state.sessions) {
    const cwd = getSessionCwd(session.id) || getPersistedSessionCwd(session.id);
    if (!cwd) continue;

    let startableCount = countedDirs.get(cwd);
    if (startableCount === undefined) {
      try {
        startableCount = (await plansClient.planStartableForDir(cwd)).length;
      } catch {
        startableCount = 0;
      }
      countedDirs.set(cwd, startableCount);
    }
    if (startableCount > 0) {
      state.planStartableCounts.set(session.id, startableCount);
    }

    try {
      const doing = await plansClient.planDoingForSession(session.id);
      if (doing.length > 0) state.planCodingCounts.set(session.id, doing.length);
      const plan = session.currentPlanId
        ? (doing.find((entry) => entry.id === session.currentPlanId) ?? doing[0])
        : doing[0];
      if (plan) {
        const prefix = plan.status === 'blocked' ? '⛔' : plan.status === 'review' ? '⏳' : '🗺️';
        const planRef = plan.humanId ? `${plan.humanId} · ${plan.title}` : plan.title;
        state.workingPlanLabels.set(session.id, `${prefix} ${planRef}`);
        state.workingPlanTooltips.set(session.id, plan.stateInfo ? `${planRef}\n${plan.stateInfo}` : planRef);
        if ((plan.sessionClaims?.length ?? 0) > 1) state.workingPlanClaims.set(session.id, { sessionClaims: plan.sessionClaims, huddle: plan.huddle });
        else state.workingPlanClaims.delete(session.id);
      } else {
        state.workingPlanLabels.delete(session.id);
        state.workingPlanTooltips.delete(session.id);
        state.workingPlanClaims.delete(session.id);
      }
    } catch {
      state.workingPlanLabels.delete(session.id);
      state.workingPlanTooltips.delete(session.id);
      state.workingPlanClaims.delete(session.id);
    }
  }

  // Populate all 5 planDir* Maps for every configured directory (active or not).
  await refreshPlanBadges();
}

// Group prefs
let groupPrefsLoaded = false;

async function initGroupPrefs(): Promise<void> {
  if (groupPrefsLoaded) return;
  try {
        const prefs = await configClient.configGetSessionGroupPrefs();
    if (prefs) {
      sessionsState.groupPrefs = {
        order: prefs.order ?? [],
        collapsed: prefs.collapsed ?? [],
        bookmarked: prefs.bookmarked ?? [],
        sessionPreviewLines: resolveSessionPreviewLines(prefs),
        sessionPreviewMinWidth: resolveSessionPreviewMinWidth(prefs),
      };
    }
  } catch (e) {
    console.error('[Bootstrap] Failed to load group prefs:', e);
  }
  groupPrefsLoaded = true;
}

// ============================================================================
// Spawn
// ============================================================================

let pendingContextText: string | null = null;

export function setPendingContextText(text: string | null): void {
  pendingContextText = text;
}

export async function doSpawn(
  cliType: string,
  workingDir?: string,
  contextText?: string,
  resumeSessionName?: string,
  sessionId?: string,
): Promise<boolean> {
  const resolvedContextText = resumeSessionName
    ? undefined
    : (contextText ?? pendingContextText ?? undefined);
  if (!resumeSessionName) pendingContextText = null;

  try {
    logEvent(`Spawning ${cliType}${workingDir ? ` in ${workingDir}` : ''}...`);
    if (!configClient.configGetSpawnCommand) {
      logEvent('Spawn failed: gamepadCli not available');
      return false;
    }

    const tm = getTerminalManager();
    if (!tm) return false;

    const spawnInfo = await configClient.configGetSpawnCommand(cliType);
    if (!spawnInfo) {
      logEvent(`Spawn failed: no command configured for ${cliType}`);
      return false;
    }

    const resolvedSessionId = sessionId || `pty-${cliType}-${Date.now()}`;
    const success = await tm.createTerminal(
      resolvedSessionId, cliType, spawnInfo.command, spawnInfo.args || [],
      workingDir, resolvedContextText, resumeSessionName,
    );

    if (success) {
      state.lastOutputTimes.set(resolvedSessionId, Date.now());
      logEvent(`Spawned embedded terminal: ${cliType}`);
      await useNavigationStore().navigateToSession(resolvedSessionId);

      setTimeout(async () => {
        try {
          await refreshSessions();
          const navStore = useNavigationStore();
          navStore.syncSidebarToSession(resolvedSessionId);
          sessionsState.activeFocus = 'sessions';
          await useChipBarStore().refresh(resolvedSessionId);
        } catch (e) { console.error('[Bootstrap] Post-spawn refresh failed:', e); }
      }, 300);
      return true;
    } else {
      logEvent(`Spawn FAILED: PTY creation returned false for ${cliType}`);
      return false;
    }
  } catch (error) {
    console.error('[Bootstrap] Failed to spawn session:', error);
    logEvent('Spawn failed');
    return false;
  }
}

export async function doSpawnShell(command: string): Promise<void> {
  const tm = getTerminalManager();
  if (!tm) throw new Error('Terminal manager is unavailable.');

  const sessionId = `pty-shell-${Date.now()}`;
  try {
    // The main process owns the platform shell; wait for its first PTY output
    // before sending the snippet so startup timing is event-driven.
    const success = await tm.createTerminal(sessionId, BUILTIN_SHELL_CLI_TYPE, '', [], undefined);
    if (!success) throw new Error('The shell session could not be created.');

    state.lastOutputTimes.set(sessionId, Date.now());
    logEvent('Spawned embedded shell terminal');
    const navStore = useNavigationStore();
    await navStore.navigateToSession(sessionId);
    navStore.syncSidebarToSession(sessionId);
    sessionsState.activeFocus = 'sessions';
    await tm.waitForFirstOutput(sessionId);

    if (!terminalClient.ptyWrite) throw new Error('PTY input is unavailable.');
    const writeResult = await terminalClient.ptyWrite(sessionId, normalizeCmdInput(command));
    if (!writeResult?.success) {
      throw new Error(writeResult?.error || 'The command could not be written to the shell.');
    }
  } finally {
    try {
      await refreshSessions();
    } catch (e) { console.error('[Bootstrap] Post-shell-spawn refresh failed:', e); }
  }
}

export async function switchToSession(sessionId: string): Promise<void> {
  const tm = getTerminalManager();
  if (tm && tm.hasTerminal(sessionId)) {
    useNavigationStore().activateSession(sessionId);
    return;
  }
  logEvent(`Session ${sessionId} is not an embedded terminal`);
}

function cleanupRendererSession(sessionId: string, detachTerminal = false): void {
  const tm = getTerminalManager();
  if (detachTerminal && tm?.hasTerminal(sessionId)) {
    tm.detachTerminal(sessionId);
  }
  tm?.removeManagedSession?.(sessionId);

  state.sessionStates.delete(sessionId);
  state.sessionActivityLevels.delete(sessionId);
  state.lastOutputTimes.delete(sessionId);
  state.artifactCounts.delete(sessionId);
  state.planCodingCounts.delete(sessionId);
  state.planStartableCounts.delete(sessionId);
  state.workingPlanLabels.delete(sessionId);
  state.workingPlanTooltips.delete(sessionId);
  state.workingPlanClaims.delete(sessionId);
  state.pendingSchedules.delete(sessionId);
  state.gridSessions.delete(sessionId);
  // Drop any pending flash so a closed/exited session leaves no lingering singleton entry.
  useFlashAttention().clear(sessionId);
}

/**
 * Close a session through the canonical main-process path. Returns true when the
 * session is confirmed gone (closed, or already "not found"), false on a real
 * failure — callers such as the runtime-group close-all flow rely on this to
 * abort before removing the group so a still-running member keeps its tag.
 */
export async function doCloseSession(sessionId: string): Promise<boolean> {
  try {
    const result = await sessionsClient.sessionClose(sessionId);
    if (!result?.success && result?.error !== 'Session not found') {
      console.error(`[Bootstrap] Failed to close session ${sessionId}:`, result?.error ?? 'unknown error');
      return false;
    }
  } catch (error) {
    console.error(`[Bootstrap] Failed to close session ${sessionId}:`, error);
    return false;
  }

  cleanupRendererSession(sessionId, true);
  await refreshSessions();
  return true;
}

/**
 * A session's terminal came back from a grid window (the user pulled it, took
 * the tile away, or closed the grid): rebuild its xterm here from the main
 * process's raw replay. Only the session the user is looking at is switched to,
 * so closing a nine-session grid does not make the terminal pane jump nine times.
 */
export async function adoptReturnedSession(sessionId: string, options: { activate?: boolean } = {}): Promise<void> {
  state.gridSessions.delete(sessionId);
  state.gridNumbers.delete(sessionId);

  try {
    await refreshSessions();
  } catch (error) {
    console.error('[Bootstrap] Failed to refresh sessions after a grid return:', error);
  }

  // Absent after the refresh means it left the grid by being closed: nothing to adopt.
  const session = state.sessions.find(s => s.id === sessionId);
  if (!session) return;

  const tm = getTerminalManager();
  if (!tm) return;

  if (!tm.has(sessionId)) {
    // Rebuild from the main process's raw replay so the new xterm gets
    // scrollback and the CLI's screen mode back.
    const attach = await terminalClient.terminalAttach?.(sessionId).catch((error: unknown) => {
      console.warn(`[Bootstrap] Replay unavailable for returned session ${sessionId}:`, error);
      return undefined;
    });
    // Closed while the replay was on its way.
    if (!state.sessions.some(s => s.id === sessionId)) return;
    // adoptTerminal is a no-op if another path re-created the view during the await.
    tm.adoptTerminal(sessionId, session.cliType, session.workingDir, session.name,
      attach?.success ? attach.replay ?? '' : undefined);
  }
  // An empty main window takes the returned session on screen: leaving nothing
  // active would show a blank pane with the row focused but not selected.
  const activate = options.activate ?? (state.activeSessionId === sessionId || state.activeSessionId === null);
  if (activate) tm.switchTo(sessionId);
}

/**
 * Follow main's placement: a session newly placed in a grid gives up its xterm
 * here (buffering output across the gap); one that came back is adopted again.
 * The adoption is tracked so a navigation that just asked for the return can
 * wait for the terminal instead of racing it.
 */
export function applyGridSnapshot(snapshot: GridSnapshot): void {
  const placed = new Map<string, number>();
  for (const grid of snapshot.grids) {
    const away = new Set(grid.inMain);
    for (const id of grid.sessionIds) if (!away.has(id)) placed.set(id, grid.id);
  }

  // Diff against what the last snapshot said, never against `gridSessions`: main updates a
  // session's windowId (which the session:updated listener mirrors into that set) BEFORE it
  // announces the placement, so by now the set already shows the new placement.
  const previous = new Set(state.gridNumbers.keys());
  state.gridNumbers = placed;
  state.gridSessions.clear();
  for (const id of placed.keys()) state.gridSessions.add(id);

  const tm = getTerminalManager();
  for (const id of placed.keys()) {
    if (!previous.has(id)) tm?.detachTerminal(id, true);
  }
  for (const id of previous) {
    if (!placed.has(id)) trackReturn(id, adoptReturnedSession(id));
  }
}

let pushWatch: PushWatch | null = null;

/** Read by call what pushes normally keep current, for when pushes are late or lost. */
const PUSHED_STATE_SOURCES = {
  sessions: refetchSessions,
  grids: readGrids,
  factories: async () => {
    const factories = useFactories();
    if (factories.loaded) await factories.refresh();
  },
  plans: () => refreshCanvasIfVisible(),
};

async function refetchSessions(): Promise<void> {
  const watch = pushWatch;
  const before = new Map(state.sessionActivityLevels);
  await refreshSessions({ keepFocus: true });
  if (watch !== pushWatch) return;
  for (const { id, activityLevel } of state.sessions) {
    // A level that changed meanwhile came from a push, which is newer than this list.
    const untouched = getSessionActivity(id) === (before.get(id) ?? 'idle');
    if (activityLevel && untouched) state.sessionActivityLevels.set(id, activityLevel);
  }
}

let gridRead: Promise<void> | null = null;
let gridPushes = 0;

/** Apply main's current grid placement; a push during the call asks for another read, or is newer itself. */
function readGrids(): Promise<void> {
  gridRead ??= (async () => {
    const watch = pushWatch;
    let seen: number;
    do {
      seen = gridPushes;
      const snapshot = await withinLimit(Promise.resolve(gridClient.gridGetSnapshot?.()));
      if (watch !== pushWatch) return;
      if (snapshot && (seen === gridPushes || watch?.distrustsPushes())) applyGridSnapshot(snapshot);
    } while (seen !== gridPushes && watch?.distrustsPushes());
  })().finally(() => { gridRead = null; });
  return gridRead;
}

function onGridPush(snapshot: GridSnapshot): void {
  gridPushes++;
  if (!pushWatch?.distrustsPushes()) {
    applyGridSnapshot(snapshot);
    return;
  }
  readGrids().catch((error: unknown) => console.warn('[Bootstrap] Failed to read the grids:', error));
}

// ============================================================================
// IPC Listeners
// ============================================================================

function setupIpcListeners(): void {
  eventsClient.onPtyActivityChange((event) => {
    if (pushWatch?.distrustsPushes()) return;
    if (event.lastOutputAt !== undefined && event.lastOutputAt > 0) {
      state.lastOutputTimes.set(event.sessionId, event.lastOutputAt);
    }
    const previous = state.sessionActivityLevels.get(event.sessionId) ?? 'idle';
    if (previous !== event.level) {
      state.sessionActivityLevels.set(event.sessionId, event.level);
    }
  });

  gridClient.onGridChanged?.(onGridPush);
  void gridClient.gridGetSnapshot?.().then(applyGridSnapshot).catch(() => undefined);

  // The pad reaches every visible window; while a grid window has OS focus it is the grid's, not ours.
  gridClient.onGridPadOwner?.(setPadFocusedGridId);
  void gridClient.gridGetPadOwner?.().then(gridId => setPadFocusedGridId(gridId ?? null)).catch(() => undefined);

  // A session leaves through its PTY exiting, or through main removing it
  // first (an MCP close), in which case no pty:exit reaches us. Both are idempotent.
  const dropSession = (sessionId: string): void => {
    cleanupRendererSession(sessionId, true);
    void refreshSessions();
  };
  eventsClient.onPtyExit(dropSession);
  eventsClient.onSessionRemoved?.(dropSession);

  // Keep the session-card artifact badges live.
  eventsClient.onArtifactChanged?.(() => { void refreshArtifactCounts(); });

  eventsClient.onNotificationClick((event) => {
    const session = state.sessions.find(s => s.id === event.sessionId);
    if (session) {
      sessionsClient.sessionSetActive?.(session.id);
      void useNavigationStore().navigateToSession(session.id);
    }
  });

  eventsClient.onSessionSpawned(async (session) => {
    const tm = getTerminalManager();
    if (!tm || tm.has(session.id)) return;
    console.log(`[ExternalSpawn] Adopting session: ${session.id} (${session.cliType})`);
    state.lastOutputTimes.set(session.id, session.lastOutputAt ?? Date.now());
    await configClient.configGetSpawnCommand(session.cliType);
    tm.adoptTerminal(session.id, session.cliType, session.workingDir, session.name);
    await refreshSessions();
  });

  // Activity transitions fire constantly across many sessions; each one used
  // to replace a state.sessions row and re-sort the whole list. Coalesce row
  // replacements into one pass per window.
  const sessionRowBatcher = createKeyedBatcher<Partial<Session>>(
    (updates) => {
      for (const [id, update] of updates) {
        const idx = state.sessions.findIndex(existing => existing.id === id);
        if (idx !== -1) state.sessions[idx] = { ...state.sessions[idx], ...update };
      }
    },
    (prev, next) => ({ ...prev, ...next }),
    SESSION_UPDATE_BATCH_MS,
  );

  eventsClient.onSessionUpdated?.((session) => {
    // Possibly older than the fetched row; the next fetch brings the current one.
    if (pushWatch?.distrustsPushes()) return;
    sessionRowBatcher.push(session.id, session);
    const displayState = session.state;
    if (displayState) {
      state.sessionStates.set(session.id, displayState);
    }
    if (session.lastOutputAt !== undefined) {
      state.lastOutputTimes.set(session.id, session.lastOutputAt);
    }
    if (session.windowId !== undefined) {
      state.gridSessions.add(session.id);
    } else {
      state.gridSessions.delete(session.id);
    }
  });

  // Plan change listener — debounced to coalesce rapid events
  if (eventsClient.onPlanChanged) {
    let planDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    eventsClient.onPlanChanged(() => {
      if (planDebounceTimer) clearTimeout(planDebounceTimer);
      planDebounceTimer = setTimeout(() => {
        planDebounceTimer = null;
        const chipBarStore = useChipBarStore();
        void refreshSessions();
        void refreshCanvasIfVisible();
        const activeSessionId = state.activeSessionId;
        // Any folder: a session in a worktree shows its project's plans, whose
        // folder is not the session's own.
        if (activeSessionId) void chipBarStore.refresh(activeSessionId);
      }, 50);
    });
  }

  // Pattern schedule listeners
  if (eventsClient.onPatternScheduleCreated) {
    eventsClient.onPatternScheduleCreated(({ sessionId, scheduledAt }) => {
      const formatted = new Date(scheduledAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      state.pendingSchedules.set(sessionId, formatted);
    });
  }
  if (eventsClient.onPatternScheduleFired) {
    eventsClient.onPatternScheduleFired(({ sessionId }) => {
      state.pendingSchedules.delete(sessionId);
    });
  }
  if (eventsClient.onPatternScheduleCancelled) {
    eventsClient.onPatternScheduleCancelled(({ sessionId }) => {
      state.pendingSchedules.delete(sessionId);
    });
  }
}

// ============================================================================
// Session cycling
// ============================================================================

/**
 * Move the session spine one step in visual sidebar order.
 *
 * Sessions are the spine; terminal/memories/artifacts/plans are
 * aspects onto whichever session is selected. Cycling therefore moves the
 * selection and deliberately leaves the focused pane alone, so you keep looking
 * at the same aspect of the next session.
 *
 * `activateSession` (not `navigateToSession`) is what preserves that: it swaps
 * the terminal and sidebar without dismissing the overlays a full navigation
 * would.
 */
export function cycleActiveSession(direction: 1 | -1): void {
  const tm = getTerminalManager();
  if (!tm) return;

  const nextId = resolveNextTerminalId(
    getTabCycleSessionIds(), tm.getSessionIds(), tm.getActiveSessionId(), direction,
  );
  if (!nextId) return;

  const navStore = useNavigationStore();
  navStore.activateSession(nextId);
  navStore.syncSidebarToSession(nextId);
}

// ============================================================================
// Main bootstrap
// ============================================================================

export interface BootstrapOptions {
  terminalContainer: HTMLElement;
  handleButton: (button: string) => void;
  handleRelease: (button: string) => void;
  onTerminalSwitch?: (sessionId: string | null) => void;
  onTerminalEmpty?: () => void;
  onTerminalTitleChange?: (sessionId: string, title: string) => void;
}

export async function bootstrap(opts: BootstrapOptions): Promise<void> {
  const {
    terminalContainer, handleButton, handleRelease,
    onTerminalSwitch, onTerminalEmpty, onTerminalTitleChange,
  } = opts;

  // Group resolution follows the live terminal cwd, not just the stored one.
  setSessionCwdResolver(getSessionCwd);
  stopNavListWatch?.();
  stopNavListWatch = watchNavListRebuild();

  // Config warmup
  try {
    await configClient.configGetAll();
  } catch (error) {
    console.warn('[Bootstrap] Failed to warm up config:', error);
  }

  // CLI types
  try {
    state.cliTypes = await configClient.configGetCliTypes();
    state.availableSpawnTypes = state.cliTypes;
  } catch (error) {
    console.error('[Bootstrap] Failed to load CLI types:', error);
  }

  // Config binding cache
  try { await initConfigCache(); }
  catch (error) { console.error('[Bootstrap] Failed to init config cache:', error); }

  // Gamepad repeat config
  await loadRepeatConfig();

  // Terminal manager
  const tm = new TerminalManager(terminalContainer);
  setTerminalManager(tm);
  setSpawnTerminalManagerGetter(() => tm); // wire sessions-spawn.ts getTerminalManager()

  tm.setOnListOutdated(scheduleListFollowUp);
  if (onTerminalEmpty) tm.setOnEmpty(onTerminalEmpty);
  // Auto-select after a close follows the sidebar's visible order — the same
  // navList-derived list Ctrl+Tab and Ctrl+N use, so collapsed-group, hidden,
  // and sessions in a grid are never picked.
  tm.setVisibleOrderProvider(getTabCycleSessionIds);
  if (onTerminalSwitch) {
    tm.setOnSwitch((sessionId) => {
      // Reconciliation only — don't call tm.switchTo (avoids re-entrancy).
      // state/sidebar/chipbar sync handled by the navigation store.
      onTerminalSwitch(sessionId ?? null);
    });
  }
  if (onTerminalTitleChange) {
    tm.setOnTitleChange((sessionId, title) => {
      const session = state.sessions.find(s => s.id === sessionId);
      if (session) session.title = title;
      onTerminalTitleChange(sessionId, title);
    });
  }

  // Plan screen dependencies
  setPlanScreenFitCallback(() => tm.fitActive());
  setPlanScreenCloseCallback(() => {
    const activeId = getTerminalManager()?.getActiveSessionId() ?? null;
    void useChipBarStore().refresh(activeId);
  });

  // IPC push listeners
  setupIpcListeners();

  pushWatch?.stop();
  pushWatch = watchPushes(PUSHED_STATE_SOURCES);

  // Gamepad
  setupGamepad(gatePadForMain(handleButton), handleRelease);

  // Auto-resume
  await autoResumeSessions(tm);

  // Load reconciled session state after resume attempts settle.
  await refreshSessions();

  // Timer refresh
  startTimerRefresh();

  // Self-update: quiet launch-time GitHub check; toasts only when a newer
  // packaged release exists. Fire-and-forget — never blocks startup.
  checkForAppUpdate();

  logEvent('Helm ready');
  console.log('[Bootstrap] Ready');
}

async function autoResumeSessions(tm: TerminalManager): Promise<void> {
  try {
    const manager = tm as TerminalManager & {
      hydrateFromStore?: () => Promise<Session[]>;
      getManagedSessions?: () => Session[];
    };
    const restoredSessions = manager.hydrateFromStore
      ? await manager.hydrateFromStore()
      : (manager.getManagedSessions?.() ?? []);
    if (!restoredSessions || restoredSessions.length === 0) return;

    const terminalIds = new Set(tm.getSessionIds());
    for (const session of restoredSessions) {
      // Skip sessions whose terminal is in a grid window
      if (session.windowId !== undefined) {
        state.gridSessions.add(session.id);
        continue;
      }
      if (session.cliSessionName && !terminalIds.has(session.id)) {
        try {
          console.log(`[AutoResume] Resuming session: ${session.id} (${session.cliType}) with name ${session.cliSessionName}`);
          const resumed = await doSpawn(session.cliType, session.workingDir, undefined, session.cliSessionName, session.id);
          if (!resumed) {
            console.warn(`[AutoResume] Resume failed for session ${session.id}; keeping persisted entry visible`);
            continue;
          }
          terminalIds.add(session.id);
          if (session.name && session.name !== session.cliType) {
            await sessionsClient.sessionRename?.(session.id, session.name);
            tm.renameSession(session.id, session.name);
          }
        } catch (err) {
          console.error(`[AutoResume] Failed to resume session ${session.id}:`, err);
        }
      }
    }
  } catch (err) {
    console.error('[AutoResume] Failed:', err);
  }
}

// Cleanup
export function teardown(): void {
  stopNavListWatch?.();
  stopNavListWatch = null;
  stopTimerRefresh();
  pushWatch?.stop();
  pushWatch = null;
  cancelListFollowUp();
  const tm = getTerminalManager();
  tm?.dispose();
  teardownGamepad();
  setTerminalManager(null);
}
