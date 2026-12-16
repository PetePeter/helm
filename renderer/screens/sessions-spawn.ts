import { configClient } from '../ipc/clients.js';
/**
 * Sessions screen — spawn flow and PTY creation.
 *
 * Extracted from sessions.ts. Depends on sessions.ts for orchestrator state and focus helpers.
 */

import { state } from '../state.js';
import { sessionsState } from './sessions-state.js';
import { primaryViewFor } from '../stores/sessions-screen.js';
import { logEvent } from '../utils.js';
import type { TerminalManager } from '../terminal/terminal-manager.js';
import { findNavIndexBySessionId, isSessionNavItem } from '../session-groups.js';

// Circular import — safe: all usages are inside function bodies, not at module-evaluation time.
import {
  loadSessions, refreshSessions, getSessionState, updateSessionsFocus, updateAllFocus,
} from './sessions.js';
import { getPlannerDirectories, refreshPlanBadges } from './sessions-plans.js';

import { useNavigationStore } from '../stores/navigation.js';
import { stepNavIndex } from '../utils/session-shortcut-map.js';
import { isPaneVisible } from '../dock-visibility-bridge.js';
import { PANE_PLAN_DIRECTORIES, PANE_QUICK_SPAWN } from '../dock-types.js';
import { useQuickSpawnStore } from '../stores/quick-spawn.js';

// ============================================================================
// Bridge state (set by main.ts to avoid circular imports)
// ============================================================================

let dirPickerBridge: ((cliType: string, dirs: Array<{ name: string; path: string; projectId?: string; projectName?: string }>, preselectedPath?: string, machineId?: string) => void) | null = null;

export function setDirPickerBridge(fn: (cliType: string, dirs: Array<{ name: string; path: string; projectId?: string; projectName?: string }>, preselectedPath?: string, machineId?: string) => void): void {
  dirPickerBridge = fn;
}

let terminalManagerGetter: (() => TerminalManager | null) | null = null;

export function setTerminalManagerGetter(fn: () => TerminalManager | null): void {
  terminalManagerGetter = fn;
}

let pendingContextText: string | null = null;

export function setPendingContextText(text: string | null): void {
  pendingContextText = text;
}

/** Hand the pending context to a spawn that does not go through doSpawn (a role spawn), once. */
export function takePendingContextText(): string | null {
  const text = pendingContextText;
  pendingContextText = null;
  return text;
}

/** Track last session switch time to debounce false activity from focus-induced PTY responses */
export let lastSwitchTime = 0;

// ============================================================================
// Helpers
// ============================================================================

/** Get the terminal manager instance (if available). */
export function getTerminalManager(): TerminalManager | null {
  return terminalManagerGetter ? terminalManagerGetter() : null;
}

export function getSessionCwd(sessionId: string): string {
  const tm = getTerminalManager();
  if (!tm) return '';
  const session = tm.getSession(sessionId);
  return session?.cwd || '';
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

// ============================================================================
// Spawn flow
// ============================================================================

/**
 * Spawn a session. Returns the created session id on success, or null on any
 * failure path (no spawn command, no config, PTY creation failed, exception) so
 * callers such as recycle-bin restore can act transactionally — e.g. only
 * re-attach a restored session to its runtime group once it actually spawned.
 */
export async function doSpawn(cliType: string, workingDir?: string, contextText?: string, resumeSessionName?: string, sessionId?: string): Promise<string | null> {
  // Resume spawns never use context text (it was one-time context for the original spawn)
  const resolvedContextText = resumeSessionName
    ? undefined
    : (contextText ?? pendingContextText ?? undefined);
  if (!resumeSessionName) pendingContextText = null;

  let spawnedId: string | null = null;
  try {
    logEvent(`Spawning ${cliType}${workingDir ? ` in ${workingDir}` : ''}...`);
    if (!configClient.configGetSpawnCommand) {
      logEvent('Spawn failed: gamepadCli not available');
      return null;
    }

    const tm = getTerminalManager();
    if (tm) {
      // Embedded terminal path — use PTY
      const spawnInfo = await configClient.configGetSpawnCommand(cliType);
      if (!spawnInfo) {
        logEvent(`Spawn failed: no command configured for ${cliType}`);
        return null;
      }

      const resolvedSessionId = sessionId || `pty-${cliType}-${Date.now()}`;
      const success = await tm.createTerminal(
        resolvedSessionId,
        cliType,
        spawnInfo.command,
        spawnInfo.args || [],
        workingDir,
        resolvedContextText,
        resumeSessionName,
      );

      if (success) {
        spawnedId = resolvedSessionId;
        logEvent(`Spawned embedded terminal: ${cliType}`);
        // Auto-select the new session through the shared navigation owner.
        await useNavigationStore().navigateToSession(resolvedSessionId);

        setTimeout(async () => {
          try {
            await loadSessions();
            await refreshPlanBadges();
            // Focus the newly spawned session in the navList
            const newIndex = findNavIndexBySessionId(sessionsState.navList, resolvedSessionId);
            if (newIndex >= 0) {
              sessionsState.sessionsFocusIndex = newIndex;
              sessionsState.activeFocus = 'sessions';
              sessionsState.cardColumn = 0;
              updateSessionsFocus();
            }
          } catch (e) { console.error('[Sessions] Post-spawn refresh failed:', e); }
        }, 300);
      } else {
        logEvent(`Spawn FAILED: PTY creation returned false for ${cliType}`);
        console.error(`[doSpawn] PTY creation failed — likely node-pty native module issue`);
      }
    }
  } catch (error) {
    console.error('[Sessions] Failed to spawn session:', error);
    logEvent('Spawn failed');
  }
  return spawnedId;
}

export async function spawnNewSession(cliType?: string, preselectedPath?: string, machineId = ''): Promise<void> {
  const resolvedType = cliType || state.availableSpawnTypes[0] || 'generic-terminal';

  try {
    if (machineId && dirPickerBridge) {
      dirPickerBridge(resolvedType, [], preselectedPath, machineId);
      return;
    }
    if (!configClient.configGetWorkingDirs) {
      logEvent('Spawn failed: gamepadCli not available');
      return;
    }
    const dirs = await configClient.configGetWorkingDirs();
    if (dirs && dirs.length > 0 && dirPickerBridge) {
      // pendingContextText survives through dirPicker — doSpawn consumes it
      dirPickerBridge(resolvedType, dirs, preselectedPath);
      return;
    }
    await doSpawn(resolvedType);
  } catch (error) {
    console.error('Spawn error:', error);
    logEvent(`Spawn error: ${error}`);
  }
}

// ============================================================================
// Terminal session switching
// ============================================================================

export async function switchToSession(sessionId: string): Promise<void> {
  // Route through the navigation store for consistent state management
  await useNavigationStore().navigateToSession(sessionId);
}

/** Auto-switch terminal based on what the D-pad just focused. */
export function autoSelectFocusedSession(): void {
  const navItem = sessionsState.navList[sessionsState.sessionsFocusIndex];
  if (!navItem || !isSessionNavItem(navItem)) return;

  const session = state.sessions.find(s => s.id === navItem.id);
  if (!session || state.gridSessions.has(session.id)) return;
  // A factory manager is reached through Chat only, and only on A/click: passing
  // over its row keeps the current view and leaves focus in the list.
  if (primaryViewFor(session.id) === 'chat') return;
  const navStore = useNavigationStore();
  navStore.activateSession(session.id);
  navStore.syncSidebarToSession(session.id);
}

// ============================================================================
// Gamepad navigation — sessions zone + spawn zone
// ============================================================================

export function handleSessionsZone(button: string, dir: string | null): void {
  const navList = sessionsState.navList;
  const count = navList.length;

  if (dir === 'right') {
    if (count === 0) return;
    const currentItem = navList[sessionsState.sessionsFocusIndex];
    // Session card: 1 state · 2 kebab (⋮) · 3 close.
    const maxColumn = currentItem?.type === 'session-card'
      ? 3
      : currentItem?.type === 'group-header'
        ? 0
        : 0;
    if (sessionsState.cardColumn < maxColumn) {
      sessionsState.cardColumn = (sessionsState.cardColumn + 1) as 0 | 1 | 2 | 3 | 4 | 5;
      updateSessionsFocus();
    }
    return;
  }
  if (dir === 'left') {
    if (sessionsState.cardColumn > 0) {
      sessionsState.cardColumn = (sessionsState.cardColumn - 1) as 0 | 1 | 2 | 3 | 4 | 5;
      updateSessionsFocus();
    }
    return;
  }

  if (dir === 'up') {
    if (count === 0) return;
    if (sessionsState.cardColumn > 0) return; // no-op when on action buttons
    // Sessions in a grid are skipped: they are not shown in the main window.
    const previous = stepNavIndex(navList, sessionsState.sessionsFocusIndex, -1, state.gridSessions);
    if (previous === null) return;
    sessionsState.sessionsFocusIndex = previous;
    sessionsState.cardColumn = 0;
    updateSessionsFocus();
    autoSelectFocusedSession();
    return;
  }
  if (dir === 'down') {
    if (sessionsState.cardColumn > 0) return; // no-op when on action buttons
    const next = count === 0 ? null : stepNavIndex(navList, sessionsState.sessionsFocusIndex, 1, state.gridSessions);
    if (next === null) {
      // Skip collapsed zones
      if (isPaneVisible(PANE_QUICK_SPAWN)) {
        sessionsState.activeFocus = 'spawn';
        sessionsState.spawnFocusIndex = 0;
        sessionsState.cardColumn = 0;
        updateAllFocus();
        return;
      }
      if (isPaneVisible(PANE_PLAN_DIRECTORIES) && getPlannerDirectories().length > 0) {
        sessionsState.activeFocus = 'plans';
        sessionsState.plansFocusIndex = 0;
        sessionsState.cardColumn = 0;
        updateAllFocus();
        return;
      }
      // Both collapsed or no plans — stay put
      return;
    }
    sessionsState.sessionsFocusIndex = next;
    sessionsState.cardColumn = 0;
    updateSessionsFocus();
    autoSelectFocusedSession();
    return;
  }
}

export function handleSpawnZone(button: string, dir: string | null): void {
  const quickSpawn = useQuickSpawnStore();
  // If spawn is collapsed, redirect to adjacent zones
  if (!isPaneVisible(PANE_QUICK_SPAWN)) {
    if (dir === 'up') {
      sessionsState.activeFocus = 'sessions';
      sessionsState.sessionsFocusIndex = Math.max(0, sessionsState.navList.length - 1);
      sessionsState.cardColumn = 0;
      updateAllFocus();
    } else if (dir === 'down' && isPaneVisible(PANE_PLAN_DIRECTORIES) && getPlannerDirectories().length > 0) {
      sessionsState.activeFocus = 'plans';
      sessionsState.plansFocusIndex = 0;
      updateAllFocus();
    }
    return;
  }

  const count = quickSpawn.tools.length;
  const cols = 2;

  if (dir === 'up') {
    const newIndex = sessionsState.spawnFocusIndex - cols;
    if (newIndex < 0) {
      sessionsState.activeFocus = 'sessions';
      sessionsState.sessionsFocusIndex = Math.max(0, sessionsState.navList.length - 1);
      sessionsState.cardColumn = 0;
      updateAllFocus();
      return;
    }
    sessionsState.spawnFocusIndex = newIndex;
    return;
  }
  if (dir === 'down') {
    const newIndex = sessionsState.spawnFocusIndex + cols;
    if (newIndex < count) {
      sessionsState.spawnFocusIndex = newIndex;
    } else if (isPaneVisible(PANE_PLAN_DIRECTORIES) && getPlannerDirectories().length > 0) {
      sessionsState.activeFocus = 'plans';
      sessionsState.plansFocusIndex = 0;
      updateAllFocus();
    }
    return;
  }
  if (dir === 'left') {
    if (quickSpawn.machineTabsFocused && quickSpawn.hasRemoteTargets) {
      quickSpawn.cycleMachine(-1);
      return;
    }
    if (sessionsState.spawnFocusIndex % cols > 0) {
      sessionsState.spawnFocusIndex--;
    }
    return;
  }
  if (dir === 'right') {
    if (quickSpawn.machineTabsFocused && quickSpawn.hasRemoteTargets) {
      quickSpawn.cycleMachine(1);
      return;
    }
    if (sessionsState.spawnFocusIndex % cols < cols - 1 && sessionsState.spawnFocusIndex + 1 < count) {
      sessionsState.spawnFocusIndex++;
    }
    return;
  }
}

export function handleSpawnZoneButton(button: string): boolean {
  const quickSpawn = useQuickSpawnStore();
  switch (button) {
    case 'A': {
      const tool = quickSpawn.tools[sessionsState.spawnFocusIndex];
      if (tool) void spawnNewSession(tool.cliType, undefined, tool.machineId);
      return true;
    }
    case 'LeftBumper':
      if (quickSpawn.hasRemoteTargets) quickSpawn.cycleMachine(-1);
      return quickSpawn.hasRemoteTargets;
    case 'RightBumper':
      if (quickSpawn.hasRemoteTargets) quickSpawn.cycleMachine(1);
      return quickSpawn.hasRemoteTargets;
    case 'B':
      sessionsState.activeFocus = 'sessions';
      updateAllFocus();
      return true;
    default:
      return false;
  }
}
