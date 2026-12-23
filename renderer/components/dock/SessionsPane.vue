<script setup lang="ts">
/**
 * SessionsPane — the `sessions` tool window (sort bar + grouped session list).
 *
 * The sort bar belongs to the list it sorts, so both live in one pane. Session
 * data comes from the existing singletons; only the handlers the shell owns
 * arrive through the pane context.
 */
import { computed, onMounted, onUnmounted, watch } from 'vue';
import SortBar from '../sidebar/SortBar.vue';
import SessionList from '../sidebar/SessionList.vue';
import SessionSelectionBar from '../sidebar/SessionSelectionBar.vue';
import OperatorSection from '../sidebar/OperatorSection.vue';
import { sessionsState } from '../../screens/sessions-state.js';
import { useAppStore } from '../../stores/app.js';
import { useChatStore } from '../../stores/chat.js';
import { useNavigationStore } from '../../stores/navigation.js';
import { useSessionsScreenStore } from '../../stores/sessions-screen.js';
import { useLlmNotificationsStore } from '../../stores/llmNotifications.js';
import Badge from '../common/Badge.vue';
import { useFlashAttention } from '../../composables/useFlashAttention.js';
import { useBroadcast } from '../../composables/useBroadcast.js';
import { useRecycleBin } from '../../composables/useRecycleBin.js';
import { resolveGroupDisplayName } from '../../session-groups.js';
import { getCliDisplayName } from '../../utils.js';
import { useHelmMainPaneContext } from '../../dock-pane-context.js';
import { openNewFactory } from '../../factory/factory-navigator.js';

defineProps<{ /** The dock has keyboard focus on this pane. */ paneFocused?: boolean }>();

const SORT_OPTIONS = [
  { value: 'name', label: 'Name' },
  { value: 'cliType', label: 'CLI Type' },
  { value: 'state', label: 'State' },
  { value: 'activity', label: 'Activity' },
];

const pane = useHelmMainPaneContext();
const sidebar = pane.sidebar;
const state = useAppStore().state;
const chat = useChatStore();
const chatSessionIds = computed(() => state.sessions.filter(session => !session.subagentOf).map(session => session.id));
const navStore = useNavigationStore();
const sessionsScreenStore = useSessionsScreenStore();
const llmNotificationsStore = useLlmNotificationsStore();
const flashAttention = useFlashAttention();

/** New factory from the list: on the active session's project, like the Factory pane's button. */
function newFactory(): void {
  const active = state.sessions.find(session => session.id === state.activeSessionId);
  void openNewFactory(active?.projectId ?? null);
}
const recycleBin = useRecycleBin();
const broadcast = useBroadcast();

onMounted(() => { void chat.start(chatSessionIds.value); });
watch(chatSessionIds, ids => { void chat.loadSessions(ids); });
onUnmounted(() => chat.stop());

// Maps each navList item's id → its index — fed to session cards/group headers as
// data-nav-index so the legacy updateSessionsFocus() can find focused elements.
const navIndexMap = computed(() => {
  const map = new Map<string, number>();
  sessionsState.navList.forEach((item, i) => { map.set(item.id, i); });
  return map;
});

</script>

<template>
  <section class="sessions-screen-section">
    <OperatorSection @open="sidebar.onSessionClick" />
    <SortBar
      :options="SORT_OPTIONS"
      :field="sidebar.getSortField()"
      :direction="sidebar.getSortDirection()"
      @change="sidebar.onSortChange"
    >
      <template #end>
        <button
          class="broadcast-btn focusable"
          type="button"
          title="Broadcast a notice to your sessions"
          aria-label="Broadcast a notice to your sessions"
          @click="broadcast.open"
        >
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 8v4h3l6 4V4L6 8H3ZM15 7.5a3.5 3.5 0 0 1 0 5" /></svg>
        </button>
      </template>
    </SortBar>
    <SessionList
      :has-sessions="sessionsState.groups.some(group => (group.totalSessionCount ?? group.sessions.length) > 0)"
      :groups="sessionsState.groups"
      :directories="sessionsState.directories"
      :projects="state.projects"
      :nav-index-map="navIndexMap"
      :active-focus="sessionsState.activeFocus"
      :focused-nav-item="navStore.focusedNavItem"
      :focus-column="sessionsState.cardColumn"
      :active-session-id="state.activeSessionId"
      :editing-session-id="sessionsState.editingSessionId"
      :session-states="state.sessionStates"
      :session-activity-levels="state.sessionActivityLevels"
      :artifact-counts="state.artifactCounts"
      :unread-chat-count-for="chat.unreadCountFor"
      :working-plan-labels="state.workingPlanLabels"
      :working-plan-tooltips="state.workingPlanTooltips"
      :pending-schedules="state.pendingSchedules"
      :grid-sessions="state.gridSessions"
      :llm-notifications="llmNotificationsStore.bySession"
      :flash-entries="flashAttention.entries"
      :get-cli-display-name="getCliDisplayName"
      :resolve-group-display-name="resolveGroupDisplayName"
      :session-shortcut-map="sessionsScreenStore.sessionShortcutMap"
      :preview-lines="sessionsState.groupPrefs.sessionPreviewLines"
      :preview-min-width="sessionsState.groupPrefs.sessionPreviewMinWidth"
      @new-group="pane.groups.newGroup"
      @new-factory="newFactory"
      @new-group-with-session="pane.groups.newGroupWithSession"
      @group-rename="pane.groups.rename"
      @group-close="pane.groups.close"
      @group-add-session="pane.groups.addSession"
      @group-remove-session="pane.groups.removeSession"
      @toggle-group-collapse="sidebar.onGroupToggleCollapse"
      @session-click="sidebar.onSessionClick"
      @commit-rename="sidebar.onCommitRename"
      @cancel-rename="sidebar.onCancelRename"
      @request-close="sidebar.onRequestClose"
      @session-state-change="sidebar.onSessionStateChange"
      @show-artifacts="pane.showArtifactsForSession"
      @cancel-schedule="sidebar.onCancelSchedule"
      @dismiss-notification="llmNotificationsStore.dismiss"
      @dismiss-session-notifications="llmNotificationsStore.dismissSession"
    />
    <SessionSelectionBar :keys-live="paneFocused" />
    <button
      class="recycle-bin-btn focusable"
      type="button"
      title="Recycle Bin — restore closed sessions"
      @click="recycleBin.modalVisible.value = true"
    >
      <span class="recycle-bin-icon">🗑️</span>
      <span class="recycle-bin-label">Recycle Bin</span>
      <Badge v-if="recycleBin.count.value > 0" class="recycle-bin-count" tone="accent">{{ recycleBin.count.value }}</Badge>
    </button>
  </section>
</template>

<style scoped>
.broadcast-btn {
  display: inline-flex;
  margin-left: auto;
  padding: 3px;
  background: var(--accent-tint);
  border: 1px solid var(--accent);
  border-radius: var(--radius-sm);
  color: var(--accent);
  cursor: pointer;
}
.broadcast-btn:hover { background: rgba(var(--accent-rgb), 0.25); }
.broadcast-btn svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linejoin: round; stroke-linecap: round; }
.recycle-bin-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  width: auto;
  /* No bottom margin: the bin is the pane's last row and anchors to its edge. */
  margin: var(--spacing-sm) var(--spacing-sm) 0;
  padding: var(--spacing-sm);
  background: var(--bg-secondary);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  cursor: pointer;
  font-size: var(--font-size-sm);
  transition: background 0.15s, border-color 0.15s;
  flex-shrink: 0;
}
.recycle-bin-btn:hover { background: var(--bg-tertiary); border-color: var(--accent); }
.recycle-bin-icon { font-size: 14px; flex-shrink: 0; }
.recycle-bin-label { color: var(--text-secondary); flex: 1; text-align: left; }
.recycle-bin-count.badge--accent.badge {
  flex-shrink: 0;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 9px;
  background: var(--accent);
  border: 0;
  color: var(--accent-contrast);
  font-size: 11px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  line-height: 18px;
}
</style>
