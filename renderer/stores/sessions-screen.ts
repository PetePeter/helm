/**
 * Sessions screen store — single authoritative owner of sessions navigation state.
 *
 * The sessionsState reactive object is defined here and re-exported from
 * screens/sessions-state.ts for backward-compatible imports. Vue components
 * should use useSessionsScreenStore() for computed helpers and actions.
 */

import { defineStore, getActivePinia } from 'pinia';
import { reactive, computed, watch } from 'vue';
import type { NavItem, SessionGroup, SessionGroupPrefs } from '../session-groups.js';
import { buildSessionGroups, buildFlatNavList, filterVisibleSessions } from '../session-groups.js';
import { countHiddenSessions } from '../hidden-sessions.js';
import { buildSessionShortcutMap } from '../utils/session-shortcut-map.js';
import { state, type Session } from '../state.js';
import { useRuntimeGroups } from '../composables/useRuntimeGroups.js';
import type { ProjectDirectoryItem } from '../screens/planner-directories.js';
import { useFactories } from './factories.js';
import { applySessionListFilter, claimedFactorySessionIds, sessionPrimaryView, type SessionListFilter, type SessionPrimaryView } from '../factory/factory-list.js';

export type SessionsFocus = 'sessions' | 'spawn' | 'plans';

export interface SessionsScreenState {
  activeFocus: SessionsFocus;
  sessionsFocusIndex: number;
  spawnFocusIndex: number;
  cardColumn: 0 | 1 | 2 | 3 | 4 | 5;
  cliTypes: string[];
  directories: ProjectDirectoryItem[];
  editingSessionId: string | null;
  /** Session whose state menu currently owns gamepad input. */
  stateDropdownSessionId: string | null;
  stateDropdownFocusIndex: number;
  /** Draft and selection mirror for the one active SessionCard rename input. */
  renameDraft: string;
  renameSelectionStart: number;
  renameSelectionEnd: number;
  /** In-memory Session List filter toggle. */
  showHiddenSessions: boolean;
  /** Session List filter: All | Factory | Normal. In memory, like the hidden toggle. */
  listFilter: SessionListFilter;
  /** Hidden local sessions not already visible as the active row. */
  readonly hiddenSessionCount: number;
  /** Shared session source for grouped rendering and sidebar navigation. */
  readonly visibleSessions: Session[];
  /** Flat navigation list (group headers + session cards) — derived, read-only. */
  readonly navList: NavItem[];
  /** Grouped session data for rendering — derived, read-only. */
  readonly groups: SessionGroup[];
  /** Persisted group preferences (order + collapse). */
  groupPrefs: SessionGroupPrefs;
  /** Focused button index within the plans grid. */
  plansFocusIndex: number;
}

/**
 * Resolve a session id to the working directory it groups under.
 *
 * The store cannot import the screen-level resolver (screens/* already import
 * this store), so the app injects it at bootstrap. The default reads the
 * session's own workingDir, which keeps the store usable standalone.
 */
let resolveSessionCwd: (sessionId: string) => string =
  sessionId => state.sessions.find(session => session.id === sessionId)?.workingDir ?? '';

/** Point group resolution at the live terminal cwd. Called once, at bootstrap. */
export function setSessionCwdResolver(resolver: (sessionId: string) => string): void {
  resolveSessionCwd = resolver;
}

/**
 * The sidebar's grouped view of state.sessions.
 *
 * Derived, never assigned. Sidebar cards used to render from a hand-rebuilt
 * snapshot, so any session change that skipped a full refresh — a lock toggle,
 * a grid move, an MCP/peer spawn — left the cards showing stale data.
 */
/** The factory tree feed; empty without Pinia so the store stays usable standalone. */
function factoryTree() {
  if (!getActivePinia()) return undefined;
  const factories = useFactories();
  return { factories: factories.factories, collapsedMembers: factories.collapsed };
}

const derivedGroups = computed<SessionGroup[]>(() => {
  const visibleIds = new Set(sessionsState.visibleSessions.map(session => session.id));
  return applySessionListFilter(buildSessionGroups(
    state.sessions,
    sessionId => resolveSessionCwd(sessionId),
    sessionsState.groupPrefs,
    useRuntimeGroups().groups.value,
    factoryTree(),
  ), sessionsState.listFilter).map(group => ({
    ...group,
    totalSessionCount: group.sessions.length,
    sessions: group.sessions.filter(session => visibleIds.has(session.id)),
  }));
});

const derivedNavList = computed<NavItem[]>(() => buildFlatNavList(
  derivedGroups.value,
  sessionsState.visibleSessions.find(session => session.role === 'operator')?.id ?? null,
  sessionsState.visibleSessions.filter(session => !!session.remote),
));

/** Factory members: never hidden (their tree folds them), so neither filtered nor counted. */
const factoryMemberIds = computed(() => claimedFactorySessionIds(factoryTree()?.factories ?? []));

const visibleSessions = computed(() => filterVisibleSessions(
  state.sessions,
  state.activeSessionId,
  sessionsState.showHiddenSessions,
  factoryMemberIds.value,
));

const hiddenSessionCount = computed(() => countHiddenSessions(state.sessions, factoryMemberIds.value));

export const sessionsState: SessionsScreenState = reactive({
  activeFocus: 'sessions',
  sessionsFocusIndex: 0,
  spawnFocusIndex: 0,
  cardColumn: 0,
  cliTypes: [],
  directories: [],
  editingSessionId: null,
  stateDropdownSessionId: null,
  stateDropdownFocusIndex: 0,
  renameDraft: '',
  renameSelectionStart: 0,
  renameSelectionEnd: 0,
  showHiddenSessions: false,
  listFilter: 'all',
  get hiddenSessionCount() { return hiddenSessionCount.value; },
  get visibleSessions() { return visibleSessions.value; },
  get navList() { return derivedNavList.value; },
  get groups() { return derivedGroups.value; },
  groupPrefs: { order: [], collapsed: [], bookmarked: [] },
  plansFocusIndex: 0,
});

watch(hiddenSessionCount, count => {
  if (count === 0) sessionsState.showHiddenSessions = false;
});

export function setSessionListFilter(filter: SessionListFilter): void {
  sessionsState.listFilter = filter;
}

/** Where the list row of `sessionId` leads: Chat for factory managers, else its terminal. */
export function primaryViewFor(sessionId: string): SessionPrimaryView {
  return sessionPrimaryView(sessionsState.groups, sessionId);
}

export function toggleShowHiddenSessions(): void {
  sessionsState.showHiddenSessions = !sessionsState.showHiddenSessions;
}

export const useSessionsScreenStore = defineStore('sessionsScreen', () => {
  const activeNavItem = computed(() =>
    sessionsState.navList[sessionsState.sessionsFocusIndex] ?? null,
  );

  const focusedGroup = computed(() => {
    const item = activeNavItem.value;
    if (!item) return null;
    if (item.type === 'group-header') {
      return sessionsState.groups.find(g => g.dirPath === item.id) ?? null;
    }
    if (item.type === 'huddle') return sessionsState.groups[item.groupIndex] ?? null;
    if (item.type === 'session-card') {
      return sessionsState.groups.find(g => g.sessions.some(s => s.id === item.id)) ?? null;
    }
    return null;
  });

  const gridSessionIds = computed<Set<string>>(() => state.gridSessions);

  const sessionShortcutMap = computed<Map<string, number>>(() =>
    buildSessionShortcutMap(sessionsState.navList, gridSessionIds.value),
  );

  function setFocus(zone: SessionsFocus): void {
    sessionsState.activeFocus = zone;
  }

  function setEditingSession(id: string | null): void {
    sessionsState.editingSessionId = id;
  }

  return {
    sessionsState,
    activeNavItem,
    focusedGroup,
    sessionShortcutMap,
    setFocus,
    setEditingSession,
  };
});
