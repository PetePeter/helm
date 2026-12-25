<script setup lang="ts">
import { scrollWithin } from '../../scroll-within.js';
/**
 * SessionList.vue — Owns the full sidebar session list surface.
 *
 * Renders the entire scrollable session-list region. App.vue keeps the lower
 * Quick Spawn and Folder Planner sections outside this component so they stay
 * pinned below the scrolling list.
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useScheduledTaskIndicatorsStore } from '../../stores/scheduled-task-indicators.js';
import SessionGroup from './SessionGroup.vue';
import SessionCard from './SessionCard.vue';
import HuddleCard from './HuddleCard.vue';
import { listEntries } from '../../factory/huddle-list.js';
import { openHuddle } from '../../plans/huddle-item.js';
import EmptyState from '../common/EmptyState.vue';
import { isNavItemFocused } from '../../session-groups.js';
import { DEFAULT_SESSION_PREVIEW_LINES, DEFAULT_SESSION_PREVIEW_MIN_WIDTH } from '../../session-preview-lines.js';
import { hiddenFooterLabel } from '../../hidden-sessions.js';
import { pickGroupFlashEntry, type FlashEntry } from '../../composables/useFlashAttention.js';
import { useSessionDrag } from '../../composables/useSessionDrag.js';
import { useSessionPreviews } from '../../composables/useSessionPreviews.js';
import { useMessageFlights } from '../../composables/useMessageFlights.js';
import { useTodosStore } from '../../stores/todos.js';
import { sessionsState, setSessionListFilter, toggleShowHiddenSessions } from '../../stores/sessions-screen.js';
import { useNavigationStore } from '../../stores/navigation.js';
import { useSessionSelectionStore } from '../../stores/session-selection.js';
import { state } from '../../state.js';
import { isKeyboardModalOpen } from '../../keyboard/install.js';
import { toggleMemberCollapse, updateSessionsFocus } from '../../screens/sessions.js';
import { createWheelStepAccumulator } from './wheel-step-accumulator.js';
import { sessionPrimaryView, type FactoryGroupInfo } from '../../factory/factory-list.js';
import { getFactoryNavigator, openFactoryPane } from '../../factory/factory-navigator.js';
import { useFactories } from '../../stores/factories.js';
import type { SessionListFilter } from '../../factory/factory-list.js';
import type { ContextUsageSample, SessionContextUsageSnapshot, SessionEta, SessionMission, SessionQuotaUsageSnapshot, UserPromptSource } from '../../../src/types/session.js';

interface SessionListDirectory {
  name: string;
  path: string;
}

interface SessionListProject {
  name: string;
  canonicalPath: string;
  alternatePaths: string[];
}

interface SessionListGroupSession {
  id: string;
  name: string;
  cliType: string;
  contextUsage?: SessionContextUsageSnapshot;
  quotaUsage?: SessionQuotaUsageSnapshot | null;
  contextHistory?: ContextUsageSample[];
  title?: string;
  cliSessionName?: string;
  /** Subagents this session is waiting on — the 🔥 badge. */
  pendingSubagents?: number;
  /** Epoch ms of first spawn; with `lastPromptAt` it feeds the row's age clock. */
  createdAt?: number;
  lastActiveAt?: number;
  createdByPeerId?: string;
  locked?: boolean;
  blockedOn?: 'startup-prompt' | 'choice-prompt';
  frozen?: boolean;
  lastPromptAt?: number;
  keepWarm?: boolean;
  eta?: SessionEta;
  mission?: SessionMission;
  lastUserPromptAt?: number;
  lastUserPromptSource?: UserPromptSource;
  peerSessionId?: string;
  peerAttached?: boolean;
  remote?: { peerId: string; sessionId: string };
  activityLevel?: string;
  state?: string;
  /** Nesting level: indents the row's info cell by depth × 12px; its preview cell never moves. Default 0. */
  depth?: number;
}

type SessionListFocusColumn = 0 | 1 | 2 | 3 | 4 | 5;

interface SessionListGroup {
  dirPath: string;
  displayName: string;
  collapsed: boolean;
  sessions: SessionListGroupSession[];
  totalSessionCount?: number;
  kind?: 'directory' | 'runtime' | 'peer' | 'factory';
  groupId?: string;
  color?: string;
  factory?: FactoryGroupInfo;
}

const props = defineProps<{
  hasSessions: boolean;
  groups: SessionListGroup[];
  directories: SessionListDirectory[];
  projects?: SessionListProject[];
  navIndexMap: Map<string, number>;
  activeFocus: string;
  focusedNavItem: { id: string; type: string } | null;
  focusColumn: SessionListFocusColumn;
  activeSessionId: string | null;
  editingSessionId: string | null;
  sessionStates: Map<string, string>;
  sessionActivityLevels: Map<string, string>;
  artifactCounts: Map<string, number>;
  unreadChatCountFor?: (sessionId: string) => number;
  workingPlanLabels: Map<string, string>;
  workingPlanTooltips: Map<string, string>;
  pendingSchedules: Map<string, string>;
  gridSessions: Set<string>;
  llmNotifications: Map<string, Array<{ id: string; title: string; content: string; createdAt?: number; kind?: 'note' }>>;
  flashEntries?: Map<string, FlashEntry>;
  getCliDisplayName: (cliType: string) => string;
  resolveGroupDisplayName: (dirPath: string, directories: SessionListDirectory[], projects?: SessionListProject[]) => string;
  sessionShortcutMap: Map<string, number>;
  /** PTY tail lines per row when the list is wide; 0 = Off (always compact). Absent = the default. */
  previewLines?: number;
  /** List width (px) from which rows show the preview cell (setting). Default 420. */
  previewMinWidth?: number;
  source?: 'local' | 'peer';
  listId?: string;
  peerOffline?: boolean;
  peerStale?: boolean;
}>();

const emit = defineEmits<{
  newGroup: [];
  /** New factory: the mouse path that needs no session (the session menu does) and no pad. */
  newFactory: [];
  newGroupWithSession: [sessionId: string];
  groupRename: [groupId: string];
  groupClose: [groupId: string];
  groupAddSession: [groupId: string, sessionId: string];
  groupRemoveSession: [sessionId: string];
  toggleGroupCollapse: [dirPath: string];
  sessionClick: [sessionId: string];
  commitRename: [sessionId: string, newName: string];
  cancelRename: [];
  requestClose: [sessionId: string, displayName: string];
  sessionStateChange: [sessionId: string, newState: string];
  showArtifacts: [sessionId: string];
  cancelSchedule: [sessionId: string];
  dismissNotification: [notificationId: string];
  dismissSessionNotifications: [sessionId: string];
  attachPeerSession: [sessionId: string];
}>();

/**
 * Props must be the same reference render to render, or the card re-renders for
 * nothing: a fresh `[]` per row per list render defeats Vue's prop comparison.
 * Same reason `:session` is the session object itself, not a copy built here,
 * and why the 1 Hz clock tick is read inside the clock spans (see ElapsedClock.vue)
 * and not in this template.
 */
const NO_TODOS: readonly never[] = Object.freeze([]);
const NO_NOTIFICATIONS: readonly never[] = Object.freeze([]);

const scheduledTaskIndicators = useScheduledTaskIndicatorsStore();
const todosStore = useTodosStore();
const usesScheduledTaskIndicators = props.source !== 'peer';
const localTodoSessionIds = computed(() => props.source === 'peer'
  ? []
  : [...new Set(props.groups.flatMap(group => group.sessions.map(session => session.id)))],
);
watch(localTodoSessionIds, ids => { void todosStore.loadSessions(ids); }, { immediate: true });

onMounted(() => {
  if (usesScheduledTaskIndicators) scheduledTaskIndicators.start();
  if (props.source !== 'peer') listEl.value?.addEventListener('wheel', onWheel, { passive: false });
  observeListWidth();
});

onUnmounted(() => {
  listEl.value?.removeEventListener('wheel', onWheel);
  widthObserver?.disconnect();
  wheelAccumulator.reset();
  if (usesScheduledTaskIndicators) scheduledTaskIndicators.stop();
});
const selection = useSessionSelectionStore();

/** Every session row in display order, grid members included: Shift+click ranges over what the user sees. */
const rowOrder = computed(() => sessionsState.navList.filter(item => item.type === 'session-card').map(item => item.id));
// A closed session must never linger in the selection and open a stale tile.
watch(rowOrder, (ids) => selection.prune(new Set(ids)));

function onSelectRow(sessionId: string, mode: 'toggle' | 'range'): void {
  if (mode === 'range') selection.extendTo(sessionId, rowOrder.value);
  else selection.toggle(sessionId);
}

const factories = useFactories();

const LIST_FILTERS: ReadonlyArray<{ id: SessionListFilter; label: string; title: string }> = [
  { id: 'all', label: 'All', title: 'Every session' },
  { id: 'factory', label: '🏭 Factory', title: 'Factories only' },
  { id: 'normal', label: 'Normal', title: 'Everything except factory members' },
];
/** Shown while there is a factory, or while a filter other than All would otherwise strand the list. */
const showListFilter = computed(() => factories.factories.length > 0 || sessionsState.listFilter !== 'all');

/** The factory row behind a card, if the session is a factory member. */
function factoryRowOf(group: SessionListGroup, sessionId: string) {
  return group.factory?.rows.get(sessionId) ?? null;
}

/** A collapsed factory's reminder; the count is the asker's unread chat, at least the question itself. */
function pendingOf(group: SessionListGroup) {
  const pending = group.factory?.pending;
  if (!pending) return null;
  const count = Math.max(1, props.unreadChatCountFor?.(pending.sessionId) ?? 0);
  return { sessionId: pending.sessionId, who: pending.who, question: pending.question, count };
}

function openChat(sessionId: string): void {
  void getFactoryNavigator()?.openSession(sessionId, 'chat');
}

function onSessionClick(sessionId: string): void {
  // Factory managers talk to the user in Chat only: never switch to their terminal.
  if (sessionPrimaryView(props.groups, sessionId) === 'chat') {
    openChat(sessionId);
    return;
  }
  if (props.source === 'peer') {
    const session = props.groups.flatMap(group => group.sessions).find(row => row.id === sessionId);
    if (!session?.peerAttached && session?.peerSessionId) {
      if (!props.peerOffline) emit('attachPeerSession', session.peerSessionId);
      return;
    }
  }
  emit('sessionClick', sessionId);
}

function onCommitRename(sessionId: string, newName: string): void {
  emit('commitRename', sessionId, newName);
}

function onRequestClose(sessionId: string, displayName: string): void {
  emit('requestClose', sessionId, displayName);
}

function onSessionStateChange(sessionId: string, newState: string): void {
  emit('sessionStateChange', sessionId, newState);
}

/** Colours driving a collapsed group-header flash — newest pulse wins (see pickGroupFlashEntry). */
function groupFlashEntry(sessions: SessionListGroupSession[]): FlashEntry | null {
  if (!props.flashEntries) return null;
  return pickGroupFlashEntry(props.flashEntries, sessions.map((session) => session.id));
}

/** Peers have no local hidden sessions to reveal. */
const hiddenLabel = computed(() => props.source === 'peer'
  ? null
  : hiddenFooterLabel(sessionsState.hiddenSessionCount, sessionsState.showHiddenSessions));

// --- PTY previews ---------------------------------------------------------

const { linesFor } = useSessionPreviews();

const previewLineCount = computed(() => props.previewLines ?? DEFAULT_SESSION_PREVIEW_LINES);

/**
 * Whether the list is wide enough for the preview column. CSS decides what is
 * SHOWN (a container query on this element); this decides what is READ, so a
 * compact list does not build preview spans, or re-render them at 4 Hz per
 * streaming session, for cells that are display:none. Without a
 * ResizeObserver (tests) the list counts as wide.
 */
// Assume compact until measured: the first measurement lands before paint, and a compact
// list (the common sidebar) then never builds preview spans at all.
const listWidth = ref(typeof ResizeObserver === 'undefined' ? Number.POSITIVE_INFINITY : 0);
const listWide = computed(() => listWidth.value >= (props.previewMinWidth ?? DEFAULT_SESSION_PREVIEW_MIN_WIDTH));
let widthObserver: ResizeObserver | null = null;

function observeListWidth(): void {
  const el = listEl.value;
  if (!el || typeof ResizeObserver === 'undefined') return;
  // Content-box width, like the container query's.
  listWidth.value = el.clientWidth;
  widthObserver = new ResizeObserver(entries => {
    const width = entries[entries.length - 1]?.contentRect.width;
    if (width !== undefined) listWidth.value = width;
  });
  widthObserver.observe(el);
}

/**
 * Reads one row's tail, or null when previews are Off. The card calls it
 * during its own render, so a busy session re-renders only its own row, not
 * the whole list. A computed, so the function is stable until the setting
 * changes and no card re-renders for nothing.
 */
const previewSource = computed<((sessionId: string) => string[]) | null>(() => {
  const count = previewLineCount.value;
  return count > 0 && listWide.value ? (sessionId: string) => linesFor(sessionId, count) : null;
});

/** Only a row with a local terminal has output to tail; a peer's unattached session does not. */
function hasLocalTerminal(session: SessionListGroupSession): boolean {
  return props.source !== 'peer' || !!session.peerAttached;
}

// --- Message flights -------------------------------------------------------

const listEl = ref<HTMLElement | null>(null);
const wheelAccumulator = createWheelStepAccumulator();

watch(() => [sessionsState.activeFocus, sessionsState.sessionsFocusIndex] as const,
  ([activeFocus, focusIndex]) => {
    if (activeFocus !== 'sessions') return;
    const root = listEl.value;
    if (!root) return;
    const focused = Array.from(root.querySelectorAll<HTMLElement>('[data-nav-index]'))
      .find(element => element.dataset.navIndex === String(focusIndex));
    if (focused) scrollWithin(root, focused);
  },
  { flush: 'post' },
);

function onWheel(event: WheelEvent): void {
  if (props.source === 'peer') return;

  event.preventDefault();
  if (isKeyboardModalOpen()) {
    wheelAccumulator.reset();
    return;
  }

  const delta = event.deltaY * (event.deltaMode === 1 ? 100 / 3 : event.deltaMode === 2 ? 100 : 1);
  const steps = wheelAccumulator.push(delta);
  if (steps === 0) return;

  sessionsState.activeFocus = 'sessions';
  sessionsState.cardColumn = 0;
  const direction = Math.sign(steps);
  const navStore = useNavigationStore();
  for (let i = 0; i < Math.abs(steps); i++) {
    const navList = sessionsState.navList;
    let nextIndex = sessionsState.sessionsFocusIndex + direction;
    while (nextIndex >= 0 && nextIndex < navList.length) {
      const item = navList[nextIndex]!;
      // Every rendered session row, hidden-but-shown included; never the
      // pinned operator or a group header (the gamepad still reaches those).
      // A session in a grid is not shown in the main window, so the wheel skips it.
      if (item.type === 'huddle' || (item.type === 'session-card' && !props.gridSessions.has(item.id))) break;
      nextIndex += direction;
    }
    if (nextIndex < 0 || nextIndex >= navList.length) break;
    if (navList[nextIndex]!.type === 'huddle') {
      // The wheel only stops on it: opening the conversation would end the scrolling.
      sessionsState.sessionsFocusIndex = nextIndex;
      updateSessionsFocus();
      continue;
    }
    const sessionId = navList[nextIndex]!.id;
    navStore.activateSession(sessionId);
    navStore.syncSidebarToSession(sessionId);
    updateSessionsFocus();
  }
}

/**
 * Where a session's envelope lands: its row, else its collapsed group's
 * header, else nowhere. Compares dataset values rather than building an
 * attribute selector: session ids and paths contain characters (mobile
 * proxies, Windows paths) that would need CSS escaping.
 */
function resolveAnchor(sessionId: string): HTMLElement | null {
  const root = listEl.value;
  if (!root) return null;
  const row = Array.from(root.querySelectorAll<HTMLElement>('[data-session-id]'))
    .find(el => el.dataset.sessionId === sessionId);
  if (row) return row;
  const huddle = sessionsState.navList.find(item => item.type === 'huddle' && item.sessionIds?.includes(sessionId));
  const huddleRow = huddle && Array.from(root.querySelectorAll<HTMLElement>('[data-huddle-id]'))
    .find(el => el.dataset.huddleId === huddle.id);
  if (huddleRow) return huddleRow;
  const group = props.groups.find(g => g.collapsed && g.sessions.some(s => s.id === sessionId));
  if (!group) return null;
  return Array.from(root.querySelectorAll<HTMLElement>('[data-dir-path]'))
    .find(el => el.dataset.dirPath === group.dirPath) ?? null;
}

const { flights, landedSessionIds, onFlightLanded, flightStyle } = useMessageFlights({ rootEl: listEl, resolveAnchor });

// Dropping a session onto the ＋ New Group segment creates a group prefilled and
// moves the session in (mirrors the mockup).
const { draggedSessionId } = useSessionDrag();
const newGroupDropActive = ref(false);

function onNewGroupDragOver(e: DragEvent): void {
  if (!draggedSessionId.value) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  newGroupDropActive.value = true;
}
function onNewGroupDragLeave(): void {
  newGroupDropActive.value = false;
}
function onNewGroupDrop(e: DragEvent): void {
  newGroupDropActive.value = false;
  const sid = draggedSessionId.value;
  if (!sid) return;
  e.preventDefault();
  emit('newGroupWithSession', sid);
}
</script>

<template>
  <div class="sessions-list-shell">
    <!-- Shared list actions. -->
    <div v-if="source !== 'peer'" class="runtime-list-actions">
      <button
        v-for="filter in showListFilter ? LIST_FILTERS : []"
        :key="filter.id"
        class="runtime-action list-filter"
        :class="{ 'list-filter--on': sessionsState.listFilter === filter.id }"
        :aria-pressed="sessionsState.listFilter === filter.id"
        :title="filter.title"
        @click="setSessionListFilter(filter.id)"
      >{{ filter.label }}</button>
      <button
        class="runtime-action"
        :class="{ 'drop-ok': newGroupDropActive }"
        title="Create a new runtime group"
        @click="emit('newGroup')"
        @dragover="onNewGroupDragOver"
        @dragleave="onNewGroupDragLeave"
        @drop="onNewGroupDrop"
      >＋ New Group</button>
      <button
        class="runtime-action"
        title="Create a new Software Factory"
        @click="emit('newFactory')"
      >＋ New factory</button>
      <!-- At the top, beside the list actions: under a long list it scrolled out of sight. -->
      <button
        v-if="hiddenLabel"
        type="button"
        class="runtime-action session-list-hidden-toggle"
        :aria-pressed="sessionsState.showHiddenSessions"
        @click="toggleShowHiddenSessions"
      >{{ hiddenLabel }}</button>
    </div>

    <div
      ref="listEl"
      class="sessions-list"
      :id="listId ?? 'sessionsList'"
      :class="{ 'sessions-list--stale': peerStale }"
      :style="{ '--session-preview-lines': previewLineCount }"
    >
      <template v-for="group in groups" :key="group.dirPath">
        <!-- Runtime groups always render (even empty); directory groups only with a visible session (all-hidden groups vanish until Show hidden). -->
        <template v-if="group.sessions.length > 0 || group.kind === 'runtime'">
          <SessionGroup
            :group="{
              dirPath: group.dirPath,
              displayName: group.kind === undefined || group.kind === 'directory'
                ? resolveGroupDisplayName(group.dirPath, directories, projects)
                : group.displayName,
              collapsed: group.collapsed,
              sessionCount: group.sessions.length,
              totalSessionCount: source === 'peer' ? undefined : group.totalSessionCount ?? group.sessions.length,
              sessions: group.sessions.map(session => ({
                id: session.id,
                name: session.name !== session.cliType ? session.name : getCliDisplayName(session.cliType),
                activityLevel: session.activityLevel || sessionActivityLevels.get(session.id) || 'idle',
              })),
              kind: source === 'peer' ? 'peer' : group.kind,
              groupId: group.groupId,
              color: group.color,
              pending: pendingOf(group),
            }"
            :nav-index="navIndexMap.get(group.dirPath) ?? -1"
            :is-focused="isNavItemFocused(activeFocus, focusedNavItem, 'group-header', group.dirPath)"
            :flash-entry="group.collapsed ? groupFlashEntry(group.sessions) : null"
            @toggle-collapse="emit('toggleGroupCollapse', $event)"
            @rename="emit('groupRename', $event)"
            @close-group="emit('groupClose', $event)"
            @add-session="(gid, sid) => emit('groupAddSession', gid, sid)"
            @remove-session="emit('groupRemoveSession', $event)"
            @open-factory="openFactoryPane"
            @open-chat="openChat"
          >

          <template v-if="!group.collapsed">
            <!-- Empty runtime group placeholder -->
            <div
              v-if="group.sessions.length === 0 && group.kind === 'runtime'"
              class="runtime-group-placeholder"
            >
              <span>No active sessions</span>
              <button
                class="placeholder-close"
                title="Close empty group"
                @click="emit('groupClose', group.groupId ?? group.dirPath)"
              >✕</button>
            </div>

            <template v-for="entry in listEntries(group.sessions, group.factory?.huddles)" :key="entry.kind === 'huddle' ? entry.huddle.planId : entry.session.id">
              <HuddleCard
                v-if="entry.kind === 'huddle'"
                :huddle="entry.huddle"
                :nav-index="navIndexMap.get(entry.huddle.planId) ?? -1"
                :depth="factoryRowOf(group, entry.huddle.sessionIds[0]!)?.depth ?? 0"
                :is-active="!!activeSessionId && entry.huddle.sessionIds.includes(activeSessionId)"
                :is-focused="isNavItemFocused(activeFocus, focusedNavItem, 'huddle', entry.huddle.planId)"
                :shortcut-key="sessionShortcutMap.get(entry.huddle.planId) ?? null"
                :show-preview="!!previewSource"
                :message-landed="entry.huddle.sessionIds.some(id => landedSessionIds.has(id))"
                @open="openHuddle"
              />
              <SessionCard
                v-else
                :session="entry.session"
                :nav-index="navIndexMap.get(entry.session.id) ?? -1"
                :session-state="source === 'peer' ? (entry.session.state || 'idle') : (sessionStates.get(entry.session.id) || 'idle')"
                :activity-level="entry.session.activityLevel || sessionActivityLevels.get(entry.session.id) || 'idle'"
                :display-name="entry.session.name !== entry.session.cliType ? entry.session.name : getCliDisplayName(entry.session.cliType)"
                :artifact-count="artifactCounts.get(entry.session.id) ?? 0"
                :unread-chat-count="source === 'peer' ? 0 : unreadChatCountFor?.(entry.session.id) ?? 0"
                :todos="source === 'peer' ? NO_TODOS : todosStore.todosFor(entry.session.id)"
                :pending-subagents="entry.session.pendingSubagents ?? 0"
                :hide-timers="source === 'peer'"
                :working-plan-label="workingPlanLabels.get(entry.session.id) || ''"
                :working-plan-tooltip="workingPlanTooltips.get(entry.session.id) || ''"
                :working-plan-claims="state.workingPlanClaims.get(entry.session.id)"
                :is-active="activeSessionId === entry.session.id"
                :is-focused="isNavItemFocused(activeFocus, focusedNavItem, 'session-card', entry.session.id)"
                :focus-column="isNavItemFocused(activeFocus, focusedNavItem, 'session-card', entry.session.id) ? focusColumn : 0"
                :is-editing="editingSessionId === entry.session.id"
                :scheduled-at="pendingSchedules.get(entry.session.id) ?? null"
                :scheduled-task-indicator-enabled="usesScheduledTaskIndicators"
                :is-in-grid="gridSessions.has(entry.session.id)"
                :grid-number="state.gridNumbers.get(entry.session.id) ?? null"
                :selected="source !== 'peer' && selection.isSelected(entry.session.id)"
                :selecting="source !== 'peer' && selection.selecting"
                :llm-notifications="llmNotifications.get(entry.session.id) ?? NO_NOTIFICATIONS"
                :flash-entry="flashEntries?.get(entry.session.id) ?? null"
                :shortcut-key="sessionShortcutMap.get(entry.session.id) ?? null"
                :depth="factoryRowOf(group, entry.session.id)?.depth ?? entry.session.depth ?? 0"
                :factory-row="factoryRowOf(group, entry.session.id)"
                :preview-source="hasLocalTerminal(entry.session) ? previewSource : null"
                :preview-placeholder="previewSource && !hasLocalTerminal(entry.session) ? 'Attach to preview' : undefined"
                :message-landed="landedSessionIds.has(entry.session.id)"
                :read-only="source === 'peer' && !entry.session.peerAttached"
                :state-read-only="source === 'peer'"
                :interaction-disabled="source === 'peer' && peerOffline && !entry.session.peerAttached"
                :stale="peerStale"
                @click="onSessionClick($event)"
                @toggle-member="toggleMemberCollapse"
                @select="onSelectRow"
                @commit-rename="onCommitRename"
                @cancel-rename="emit('cancelRename')"
                @close="onRequestClose"
                @state-change="onSessionStateChange"
                @show-artifacts="emit('showArtifacts', $event)"
                @cancel-schedule="emit('cancelSchedule', $event)"
                @dismiss-notification="emit('dismissNotification', $event)"
                @dismiss-session-notifications="emit('dismissSessionNotifications', $event)"
              />
            </template>
          </template>
          </SessionGroup>
        </template>
      </template>

      <EmptyState
        v-if="!hasSessions"
        class="session-list-empty"
        :title="source === 'peer' ? 'No sessions on this computer' : 'No active sessions'"
      />

      <span
        v-for="flight in flights"
        :key="flight.id"
        class="message-flight"
        :style="flightStyle(flight)"
        aria-hidden="true"
        @animationend="onFlightLanded(flight.id)"
      >
        <svg width="18" height="12" viewBox="0 0 18 12" fill="none" aria-hidden="true">
          <rect x="0.75" y="0.75" width="16.5" height="10.5" rx="1.5" stroke="currentColor" stroke-width="1.5" />
          <path d="M1.5 1.5 9 7l7.5-5.5" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" />
        </svg>
      </span>
    </div>

  </div>
</template>

<style scoped>
/* Session Cards (sidebar vertical list) */
.sessions-list-shell {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  padding: var(--spacing-xs);
  gap: 6px;
}

.sessions-list {
  /* The rows' preview column switches on by THIS box's width, not the window's (measured in
     script against the user's setting): the list sits in a dock pane, a pop-out, or a
     phone-width peer view, and all of them resize independently of the window. */
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow-y: auto;
  flex: 1;
  min-height: 0;
  position: relative;
}


/* Runtime group creation and actions. */
.runtime-list-actions {
  display: flex;
  width: 100%;
  flex: 0 0 auto;
  border: 1px dashed #3a4150;
  border-radius: var(--radius-md, 8px);
  overflow: hidden;
  margin-bottom: 6px;
}
.runtime-list-actions .runtime-action {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 7px;
  background: transparent;
  color: var(--accent);
  border: none;
  cursor: pointer;
  font-size: 12px;
  user-select: none;
}
.runtime-list-actions .list-filter--on {
  background: var(--bg-tertiary);
  color: var(--text-primary);
}
.runtime-list-actions .runtime-action:hover { background: var(--bg-tertiary); }
.runtime-list-actions .runtime-action.drop-ok {
  background: #1d2a1d;
  color: var(--activity-active, #44cc44);
}

/* Empty runtime group placeholder */
.runtime-group-placeholder {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--text-dim);
  font-style: italic;
  font-size: 11.5px;
  padding: 6px 10px 6px 14px;
}
.runtime-group-placeholder .placeholder-close {
  margin-left: auto;
  border: none;
  background: transparent;
  color: var(--text-dim);
  cursor: pointer;
  font-size: 12px;
  padding: 2px 5px;
  border-radius: 6px;
}
.runtime-group-placeholder .placeholder-close:hover {
  background: rgba(120, 130, 150, 0.2);
  color: var(--text-primary);
}

/* Flights are drawn in list coordinates, so they scroll with the rows. */
.session-list-empty { flex: 1; }

/* Centred on its anchor point; flies by the offset to the recipient. */
.message-flight {
  position: absolute;
  z-index: 6;
  margin: -6px 0 0 -9px;
  pointer-events: none;
  color: var(--flight-colour, var(--status-ready));
  animation: session-message-flight 1s ease-in-out forwards;
}
.message-flight svg { display: block; filter: drop-shadow(0 0 3px var(--flight-colour, var(--status-ready))); }

@keyframes session-message-flight {
  from { transform: translate(0, 0); }
  to { transform: translate(var(--flight-dx, 0), var(--flight-dy, 0)); }
}
</style>
