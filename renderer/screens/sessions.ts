import { configClient, plansClient, sessionsClient } from '../ipc/clients.js';
/**
 * Sessions screen — sidebar state, navigation handlers, and public API.
 *
 * Vue renders the grouped session list. This module owns the navigation state,
 * keyboard/gamepad routing, and non-visual session services.
 */

import { state } from '../state.js';
import { VALID_SESSION_STATES } from '../../src/types/session.js';
import { buildPlannerDirectories, buildPlannerDirectorySource } from './planner-directories.js';
import { sessionsState } from './sessions-state.js';
import { useFactories } from '../stores/factories.js';
import { primaryViewFor } from '../stores/sessions-screen.js';
import { openHuddle } from '../plans/huddle-item.js';
import { getFactoryNavigator } from '../factory/factory-navigator.js';
import { logEvent, getCliDisplayName, toDirection } from '../utils.js';
import type { Session } from '../state.js';
import { closeConfirm, setCloseConfirmCallback, showSessionMenu } from '../stores/modal-bridge.js';
import { sortSessions } from '../sort-logic.js';
import { getOrderedSessionIds } from '../utils/session-shortcut-map.js';
import {
  toggleCollapse,
  findNavIndexBySessionId,
} from '../session-groups.js';
import { resolveSessionPreviewLines, resolveSessionPreviewMinWidth, type SessionPreviewLines } from '../session-preview-lines.js';
import { useRuntimeGroups } from '../composables/useRuntimeGroups.js';
import { useNavigationStore } from '../stores/navigation.js';
import { loadStoredSessions } from '../session-store.js';

// Sub-module imports — circular at module level, safe because all usages are in function bodies.
import {
  updateStatusCounts,
  commitRename, cancelRename,
  sessionsSortField, sessionsSortDirection,
} from '../sidebar/session-services.js';

import {
  getSessionCwd, getTerminalManager,
  handleSessionsZone, handleSpawnZone, handleSpawnZoneButton,
  clamp,
} from './sessions-spawn.js';

import {
  handlePlansZone, handlePlansZoneButton, refreshPlanBadges,
} from './sessions-plans.js';

// Re-export public API from sub-modules so all consumers import from sessions.ts only.
export {
  doSpawn,
  setDirPickerBridge, setTerminalManagerGetter, setPendingContextText,
  spawnNewSession, switchToSession,
  getSessionCwd, getTerminalManager,
} from './sessions-spawn.js';

// ============================================================================
// Session state maps
// ============================================================================

const sessionStates = new Map<string, string>();

// Plan count caches — updated when plan chips refresh
const planCodingCounts = new Map<string, number>();
const planStartableCounts = new Map<string, number>();

export function getPlanCodingCountCache(sessionId: string): number {
  return planCodingCounts.get(sessionId) ?? 0;
}

export function setPlanCodingCountCache(sessionId: string, count: number): void {
  planCodingCounts.set(sessionId, count);
}

export function getPlanStartableCountCache(sessionId: string): number {
  return planStartableCounts.get(sessionId) ?? 0;
}

export function setPlanStartableCountCache(sessionId: string, count: number): void {
  planStartableCounts.set(sessionId, count);
}


export function getSessionState(sessionId: string): string {
  return sessionStates.get(sessionId) || 'idle';
}

export async function setSessionState(sessionId: string, newState: string): Promise<void> {
  const previous = sessionStates.get(sessionId) ?? state.sessionStates.get(sessionId) ?? 'idle';
  if (previous === newState) return;

  try {
    if (!sessionsClient.sessionSetState) return;
    const result = await sessionsClient.sessionSetState(sessionId, newState);
    if (result?.success === false) {
      logEvent(`State change failed: ${result.error}`);
      return;
    }

    sessionStates.set(sessionId, newState);

    const session = state.sessions.find(item => item.id === sessionId);
    state.sessionStates.set(sessionId, newState);
    if (session) {
      (session as any).state = newState;
    }

    if (sessionsSortField === 'state') {
      await loadSessionsData();
    }

    updateSessionsFocus();
  } catch (error) {
    console.error('[Sessions] Failed to set session state:', error);
    logEvent('State change failed');
  }
}

export function removeSessionState(sessionId: string): void {
  sessionStates.delete(sessionId);
}

/** Get session activity level — reads from reactive state updated by useAppBootstrap. */
export function getSessionActivity(sessionId: string): string {
  return state.sessionActivityLevels.get(sessionId) ?? 'idle';
}

// ============================================================================
// Group prefs
// ============================================================================

let groupPrefsLoaded = false;

async function initSessionGroupPrefs(): Promise<void> {
  if (groupPrefsLoaded) return;
  try {
    const prefs = await configClient.configGetSessionGroupPrefs();
    if (prefs) {
      sessionsState.groupPrefs = normalizeGroupPrefs(prefs);
      useFactories().setCollapsed(prefs.collapsedMembers ?? []);
    }
  } catch (e) {
    console.error('[Sessions] Failed to load group prefs:', e);
  }
  groupPrefsLoaded = true;
}

/** Persisted prefs are raw: the line count is validated and legacy mode migrated here. */
type StoredGroupPrefs = Partial<Omit<typeof sessionsState.groupPrefs, 'sessionPreviewLines'>>
  & Parameters<typeof resolveSessionPreviewLines>[0];

function normalizeGroupPrefs(prefs: StoredGroupPrefs): typeof sessionsState.groupPrefs {
  return {
    order: prefs.order ?? [],
    collapsed: prefs.collapsed ?? [],
    bookmarked: prefs.bookmarked ?? [],
    // Settings files from before the line count carry only the old mode; migrate on load.
    sessionPreviewLines: resolveSessionPreviewLines(prefs),
    sessionPreviewMinWidth: resolveSessionPreviewMinWidth(prefs),
  };
}

/** Ensure order array contains all current dir paths (appends missing ones). */
async function saveGroupPrefs(): Promise<void> {
  try {
        await configClient.configSetSessionGroupPrefs({
      order: [...sessionsState.groupPrefs.order],
      collapsed: [...sessionsState.groupPrefs.collapsed],
      // Only sessions that still exist: a closed manager's id would otherwise linger forever.
      collapsedMembers: useFactories().collapsedIds.filter(id => state.sessions.some(s => s.id === id)),
      sessionPreviewLines: resolveSessionPreviewLines(sessionsState.groupPrefs),
      sessionPreviewMinWidth: resolveSessionPreviewMinWidth(sessionsState.groupPrefs),
    });
  } catch (e) {
    console.error('[Sessions] Failed to save group prefs:', e);
  }
}

/**
 * Set or clear a session's closure lock. Shared by the card button and the
 * gamepad column so the two cannot diverge; the resulting state arrives back
 * through session:updated, so nothing is mirrored locally.
 */
export async function setSessionLocked(sessionId: string, locked: boolean): Promise<void> {
  try {
    await sessionsClient.sessionSetLocked?.(sessionId, locked);
  } catch (e) {
    console.error('[Sessions] Failed to set session lock:', e);
  }
}

/** Hide or restore a session in the Session List; state returns through session:updated. */
export async function setSessionHidden(sessionId: string, hidden: boolean): Promise<void> {
  try {
    await sessionsClient.sessionSetHidden?.(sessionId, hidden);
  } catch (e) {
    console.error('[Sessions] Failed to set session visibility:', e);
  }
}

/** Freeze or thaw a session; state returns through session:updated like the lock. */
export async function setSessionFrozen(sessionId: string, frozen: boolean): Promise<void> {
  try {
    await sessionsClient.sessionSetFrozen?.(sessionId, frozen);
  } catch (e) {
    console.error('[Sessions] Failed to set session freeze:', e);
  }
}

/** Keep the session's prompt cache warm (KeepWarmer pings), or stop. */
export async function setSessionKeepWarm(sessionId: string, on: boolean): Promise<void> {
  try {
    await sessionsClient.sessionSetKeepWarm?.(sessionId, on);
  } catch (e) {
    console.error('[Sessions] Failed to set keep-warm:', e);
  }
}

export async function toggleGroupCollapse(dirPath: string): Promise<void> {
  // Runtime groups own their collapse state in the runtime-group store (keyed by
  // group id, which is the nav header id). Directory collapse stays in prefs.
  const runtime = useRuntimeGroups().groups.value.find(g => g.id === dirPath);
  if (runtime) {
    await useRuntimeGroups().setCollapsed(runtime.id, !runtime.collapsed);
    await loadSessions();
    return;
  }
  sessionsState.groupPrefs = {
    ...sessionsState.groupPrefs,
    collapsed: toggleCollapse(sessionsState.groupPrefs.collapsed, dirPath),
  };
  await saveGroupPrefs();
  await loadSessions();
}

/** Collapse or expand a factory manager's subtree in the list, and remember it across restarts. */
export async function toggleMemberCollapse(sessionId: string): Promise<void> {
  useFactories().toggleCollapsed(sessionId);
  await saveGroupPrefs();
}

/** Persist how many PTY lines each wide Session List row previews (0 = Off). */
export async function setSessionPreviewLines(lines: SessionPreviewLines): Promise<void> {
  sessionsState.groupPrefs = { ...sessionsState.groupPrefs, sessionPreviewLines: lines };
  await saveGroupPrefs();
}

/** Persist the Session List width (px) from which rows show the preview cell. */
export async function setSessionPreviewMinWidth(px: number): Promise<void> {
  sessionsState.groupPrefs = { ...sessionsState.groupPrefs, sessionPreviewMinWidth: resolveSessionPreviewMinWidth({ sessionPreviewMinWidth: px }) };
  await saveGroupPrefs();
}

/** Remove a directory bookmark — empty group header disappears. */
export async function removeBookmark(dirPath: string): Promise<void> {
  try {
    await configClient.configRemoveBookmarkedDir(dirPath);
    const bookmarked = sessionsState.groupPrefs.bookmarked ?? [];
    sessionsState.groupPrefs = {
      ...sessionsState.groupPrefs,
      bookmarked: bookmarked.filter(d => d !== dirPath),
    };
    await loadSessions();
  } catch (e) {
    console.error('[Sessions] Failed to remove bookmark:', e);
  }
}

/** Get the session at the current nav focus (only if it's a session-card). */
function getSessionAtFocus(): Session | undefined {
  const navItem = sessionsState.navList[sessionsState.sessionsFocusIndex];
  if (!navItem || navItem.type !== 'session-card') return undefined;
  return state.sessions.find(s => s.id === navItem.id);
}

type CloseSession = (sessionId: string) => void | Promise<unknown>;

function confirmCloseSession(closeSession?: CloseSession): void {
  const session = getSessionAtFocus();
  if (!session) return;
  confirmCloseSessionById(session.id, closeSession);
}

export function confirmCloseSessionById(sessionId: string, closeSession?: CloseSession): void {
  const session = state.sessions.find(s => s.id === sessionId);
  if (!session) return;
  const displayName = session.name !== session.cliType
    ? session.name
    : getCliDisplayName(session.cliType);

  closeConfirm.visible = true;
  closeConfirm.sessionId = session.id;
  closeConfirm.sessionName = displayName;
  setCloseConfirmCallback(closeSession ? (targetSessionId) => { void closeSession(targetSessionId); } : null);
}

function getDirPathForSession(sessionId: string): string | null {
  const session = state.sessions.find(item => item.id === sessionId);
  if (session?.projectPath) return session.projectPath;
  return session?.workingDir ?? getSessionCwd(sessionId) ?? null;
}

function getFocusedGroupDirPath(): string | null {
  const navItem = sessionsState.navList[sessionsState.sessionsFocusIndex];
  if (navItem?.type === 'group-header') {
    // A factory header's id is a nav key, not a folder: use its first member's folder.
    const group = sessionsState.groups[navItem.groupIndex];
    if (group?.kind !== 'factory') return navItem.id;
    const first = group.sessions[0];
    return first ? getDirPathForSession(first.id) : null;
  }
  if (navItem?.type === 'session-card') {
    return getDirPathForSession(navItem.id) ?? sessionsState.groups[navItem.groupIndex]?.dirPath ?? null;
  }
  if (navItem?.type === 'huddle') return getDirPathForSession(navItem.sessionIds![0]!);
  if (sessionsState.activeFocus === 'plans') {
    return buildPlannerDirectories(
      buildPlannerDirectorySource(sessionsState.directories, state.projects ?? []),
    )[sessionsState.plansFocusIndex]?.path ?? null;
  }
  return null;
}

function resolvePlanShortcutDirPath(preferredSessionId?: string): string | null {
  if (preferredSessionId) return getDirPathForSession(preferredSessionId);
  return getFocusedGroupDirPath()
    ?? (state.activeSessionId ? getDirPathForSession(state.activeSessionId) : null)
    ?? sessionsState.groups[0]?.dirPath
    ?? buildPlannerDirectories(buildPlannerDirectorySource(sessionsState.directories, state.projects ?? []))[0]?.path
    ?? null;
}

export async function triggerNewPlanShortcut(preferredSessionId?: string): Promise<void> {
  const dirPath = resolvePlanShortcutDirPath(preferredSessionId);
  if (!dirPath || !plansClient.planCreate) return;
  try {
    await plansClient.planCreate(dirPath, 'New Plan', '');
    await loadSessions();
    void refreshPlanBadges();
  } catch (err) {
    console.error('[Sessions] Ctrl+N plan create failed:', err);
  }
}

// ============================================================================
// Public API
// ============================================================================

export async function loadSessions(): Promise<void> {
  await initSessionGroupPrefs();
  await loadSessionsData();
  void refreshPlanBadges();
  updateStatusCounts();
}


export function handleSessionsScreenButton(button: string, closeSession?: CloseSession): boolean {
  // State dropdown intercepts all input when open
  if (sessionsState.stateDropdownSessionId !== null) {
    handleStateDropdownButton(button);
    return true; // consumed
  }

  // Rename mode intercepts all input
  if (sessionsState.editingSessionId) {
    if (button === 'A') {
      void commitRename(sessionsState.editingSessionId, sessionsState.renameDraft);
      return true;
    }
    if (button === 'B') {
      cancelRename();
      return true;
    }
    if (button === 'DPadLeft' || button === 'DPadRight') {
      const pos = sessionsState.renameSelectionStart;
      const next = button === 'DPadLeft'
        ? Math.max(0, pos - 1)
        : Math.min(sessionsState.renameDraft.length, pos + 1);
      sessionsState.renameSelectionStart = next;
      sessionsState.renameSelectionEnd = next;
      return true;
    }
    return true; // consume all other buttons
  }

  const dir = toDirection(button);

  if (dir) {
    // D-pad navigation — always consumed
    if (sessionsState.activeFocus === 'sessions') {
      handleSessionsZone(button, dir);
    } else if (sessionsState.activeFocus === 'plans') {
      handlePlansZone(button, dir);
    } else {
      handleSpawnZone(button, dir);
    }
    return true;
  }

  // Non-directional buttons: check specific handlers
  if (sessionsState.activeFocus === 'sessions') {
    return handleSessionsZoneButton(button, closeSession);
  } else if (sessionsState.activeFocus === 'plans') {
    return handlePlansZoneButton(button);
  } else {
    return handleSpawnZoneButton(button);
  }
}

export function updateSessionHighlight(): void {
  sessionsState.cardColumn = 0;
  updateSessionsFocus();
}

/** Sync sidebar session highlight after a tab switch (e.g. Ctrl+Tab) */
export function syncSessionHighlight(sessionId: string): void {
  const idx = findNavIndexBySessionId(sessionsState.navList, sessionId);
  if (idx >= 0) {
    sessionsState.sessionsFocusIndex = idx;
    sessionsState.cardColumn = 0;
    const result = useNavigationStore().activateSession(sessionId);
    if (result.kind === 'unavailable') return;
    useNavigationStore().syncSidebarToSession(sessionId);
    updateSessionsFocus();
  }
}

/**
 * Returns session IDs in visual display order for Ctrl+Tab cycling.
 * Delegates to getOrderedSessionIds for a single ordering source shared
 * with the Ctrl+N shortcut map. Collapsed-group sessions are naturally
 * absent from navList and thus excluded.
 */
export function getTabCycleSessionIds(): string[] {
  const gridSessionIds = state.gridSessions;
  return getOrderedSessionIds(sessionsState.navList, gridSessionIds);
}

// ============================================================================
// Data loading
// ============================================================================

export async function loadSessionsData(): Promise<void> {
  // The factory tree claims its members' rows, so it must be as fresh as the list.
  useFactories().refreshIfFollowing();

  // Build the list in a local array and assign atomically at the end.
  // Previously we did `state.sessions = []` up-front and pushed after awaits,
  // which caused a race: concurrent callers (e.g. rapid PTY state changes
  // each firing loadSessions via setSessionState) would all reset to [] then
  // push N entries each, yielding N×callers duplicates on the session list.
  const nextSessions: Session[] = [];
  let managedSessions: Session[] = [];
  try {
    const tm = getTerminalManager() as (ReturnType<typeof getTerminalManager> & {
      hydrateFromStore?: () => Promise<Session[]>;
      getManagedSessions?: () => Session[];
    });
    managedSessions = tm?.hydrateFromStore
      ? await tm.hydrateFromStore()
      : (tm?.getManagedSessions?.() ?? await loadStoredSessions());
  } catch (e) {
    console.error('[Sessions] Failed to load managed sessions:', e);
    // A failed load says nothing about which sessions exist: keep what is known.
    managedSessions = getTerminalManager()?.getManagedSessions?.() ?? state.sessions;
  }
  for (const session of managedSessions) {
    nextSessions.push(session);
    if (!state.lastOutputTimes.has(session.id) && session.lastOutputAt && session.lastOutputAt > 0) {
      state.lastOutputTimes.set(session.id, session.lastOutputAt);
    }
  }

  // Sort sessions by user preference
  state.sessions = sortSessions(
    nextSessions,
    sessionsSortField,
    sessionsSortDirection,
    getSessionState,
    getSessionCwd,
    getSessionActivity,
  );

  // groups and navList derive from state.sessions (stores/sessions-screen.ts);
  // assigning state.sessions above is what rebuilds them.

  try {
    sessionsState.cliTypes = await configClient.configGetCliTypes();
  } catch (e) { console.error('[Sessions] Failed to load CLI types:', e); }

  try {
    sessionsState.directories = (await configClient.configGetWorkingDirs()) || [];
  } catch (e) { console.error('[Sessions] Failed to load directories:', e); }

  // Clamp focus indices after data reload
  const activeIdx = state.activeSessionId
    ? findNavIndexBySessionId(sessionsState.navList, state.activeSessionId)
    : -1;
  sessionsState.sessionsFocusIndex = activeIdx >= 0
    ? activeIdx
    : clamp(sessionsState.sessionsFocusIndex, 0, Math.max(0, sessionsState.navList.length - 1));
  sessionsState.spawnFocusIndex = clamp(
    sessionsState.spawnFocusIndex, 0, Math.max(0, sessionsState.cliTypes.length - 1),
  );
}

// ============================================================================
// State dropdown handlers
// ============================================================================

/** Open the state dropdown for the focused session through shared reactive state. */
function openStateDropdownForFocused(): void {
  const session = getSessionAtFocus();
  if (!session) return;
  const activeIndex = VALID_SESSION_STATES.findIndex(value => value === getSessionState(session.id));
  sessionsState.stateDropdownFocusIndex = activeIndex >= 0 ? activeIndex : 0;
  sessionsState.stateDropdownSessionId = session.id;
}

/** Handle gamepad buttons while the state dropdown is open. */
function handleStateDropdownButton(button: string): void {
  const sessionId = sessionsState.stateDropdownSessionId;
  if (!sessionId) return;
  const dir = toDirection(button);

  if (dir === 'up') {
    sessionsState.stateDropdownFocusIndex = Math.max(0, sessionsState.stateDropdownFocusIndex - 1);
    return;
  }
  if (dir === 'down') {
    sessionsState.stateDropdownFocusIndex = Math.min(
      VALID_SESSION_STATES.length - 1,
      sessionsState.stateDropdownFocusIndex + 1,
    );
    return;
  }
  if (button === 'A') {
    const selectedState = VALID_SESSION_STATES[sessionsState.stateDropdownFocusIndex];
    sessionsState.stateDropdownSessionId = null;
    if (selectedState) void setSessionState(sessionId, selectedState);
    return;
  }
  if (button === 'B') {
    sessionsState.stateDropdownSessionId = null;
    return;
  }
  // Other buttons: ignore while dropdown is open
}

// ============================================================================
// Gamepad navigation — sessions zone button actions
// ============================================================================

function handleSessionsZoneButton(button: string, closeSession?: CloseSession): boolean {
  const navItem = sessionsState.navList[sessionsState.sessionsFocusIndex];
  if (!navItem) return false;

  if (navItem.type === 'huddle') {
    // Every other button would act on the session shown elsewhere, which is not what is selected here.
    if (button === 'A') void openHuddle(navItem.id);
    return true;
  }

  if (button === 'A') {
    if (navItem.type === 'group-header') {
      if (sessionsState.cardColumn === 0) {
        toggleGroupCollapse(navItem.id);
        return true;
      }
      return true; // consumed
    }
    // session-card
    if (sessionsState.cardColumn === 1) {
      openStateDropdownForFocused();
      return true;
    }
    // Column 2 is the row's kebab (⋮): session actions.
    if (sessionsState.cardColumn === 2) {
      showSessionMenu(navItem.id);
      return true;
    }
    if (sessionsState.cardColumn === 3) {
      confirmCloseSession(closeSession);
      return true;
    }
    // A factory manager answers in Chat, never its terminal.
    if (primaryViewFor(navItem.id) === 'chat') {
      void getFactoryNavigator()?.openSession(navItem.id, 'chat');
      return true;
    }
    // col=0: fall through to config bindings
    return false;
  }
  if (button === 'B') {
    if (sessionsState.cardColumn > 0) {
      sessionsState.cardColumn = (sessionsState.cardColumn - 1) as 0 | 1 | 2 | 3 | 4 | 5;
      updateSessionsFocus();
      return true;
    }
    return false;
  }
  // X, Y, bumpers, triggers — fall through to config bindings
  return false;
}

// ============================================================================
// Focus update helpers
// ============================================================================

export function updateSessionsFocus(): void {
  // Vue renders the sidebar highlight from the identity-based focusedNavItem
  // (see isNavItemFocused). Keep that identity in lockstep with the numeric
  // stepping cursor for all nav item types so D-pad/keyboard moves onto
  // group headers and session rows consistently.
  if (sessionsState.activeFocus === 'sessions') {
    try { useNavigationStore().captureCurrentFocus(); } catch { /* store not ready */ }
  }
  // SessionList watches this reactive cursor and scrolls its own rendered row.
}

export function updateAllFocus(): void {
  updateSessionsFocus();
}

export function refreshSessions(): void {
  loadSessions().catch(e => console.error('[Sessions] Refresh failed:', e));
  logEvent('Sessions refreshed');
}

// ============================================================================
// Keyboard navigation
// ============================================================================

/**
 * Navigation keys, expressed as the gamepad buttons they stand for.
 *
 * Keyboard and gamepad navigation are the same operation, so they share one
 * router (`useInputRouter`) that dispatches by focused pane. This map used to
 * be a capture-phase `document` listener here that re-implemented that pane
 * dispatch — plan and sessions branches inline — and gated it on
 * `state.currentScreen`, a concept the dock replaced.
 */
export const NAVIGATION_KEY_BUTTONS: Readonly<Record<string, string>> = Object.freeze({
  ArrowUp: 'DPadUp',
  ArrowDown: 'DPadDown',
  ArrowLeft: 'DPadLeft',
  ArrowRight: 'DPadRight',
  Enter: 'A',
  Escape: 'B',
  Delete: 'X',
  F5: 'Y',
});
