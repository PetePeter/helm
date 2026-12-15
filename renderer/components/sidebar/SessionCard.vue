<script setup lang="ts">
/**
 * SessionCard.vue — Single session card with activity dot, state, badges, timer, rename.
 *
 * Reactive sidebar row for one terminal session. Props drive all rendering
 * and events route session commands through sidebar services.
 */
import { ref, computed, nextTick, watch, onBeforeUnmount } from 'vue';
import NotificationCarousel from './NotificationCarousel.vue';
import { useRuntimeGroups } from '../../composables/useRuntimeGroups.js';
import { useSessionDrag } from '../../composables/useSessionDrag.js';
import { formatHelmRef } from '../../lib/helm-ref.js';
import { getCliDisplayName, resolveCliTypeRecord, showFormModal } from '../../utils.js';
import { useLlmNotificationsStore } from '../../stores/llmNotifications.js';
import { expireAfterMs } from '../../../src/session/prompt-staleness.js';
import type { ContextUsageSample, SessionContextUsageSnapshot, SessionEta, SessionMission, SessionQuotaUsageSnapshot, UserPromptSource } from '../../../src/types/session.js';
import { contextMenu, showSessionMenu } from '../../stores/modal-bridge.js';
import ContextRing from './ContextRing.vue';
import SessionRowChips from './SessionRowChips.vue';
import type { SessionTodo } from '../../../src/types/todo.js';
import Badge from '../common/Badge.vue';
import { placeDropdown, planRowChips, rowStatusIcons } from '../../session-row.js';
import { useScheduledTaskIndicatorsStore } from '../../stores/scheduled-task-indicators.js';
import { describeEta } from '../../session-eta.js';
import ElapsedClock from './ElapsedClock.vue';
import EtaTimer from './EtaTimer.vue';
import FactoryRoleTag from '../factory/FactoryRoleTag.vue';
import type { FactoryRowMeta } from '../../factory/factory-list.js';
import { sessionsState } from '../../stores/sessions-screen.js';
import { VALID_SESSION_STATES } from '../../../src/types/session.js';

function openSessionMenu(event: MouseEvent): void {
  showSessionMenu(props.session.id, { x: event.clientX, y: event.clientY });
}

function onCardContextMenu(event: MouseEvent): void {
  if (!canOpenSessionMenu.value) return;
  event.preventDefault();
  event.stopPropagation();
  openSessionMenu(event);
}

// --- Types ---

export interface SessionCardSession {
  id: string;
  name: string;
  cliType: string;
  contextUsage?: SessionContextUsageSnapshot;
  quotaUsage?: SessionQuotaUsageSnapshot | null;
  contextHistory?: ContextUsageSample[];
  title?: string;
  cliSessionName?: string;
  /** Epoch ms when the session was first spawned. */
  createdAt?: number;
  /** Epoch ms when the activity dot last left green. */
  lastActiveAt?: number;
  /** Remote Fleet peer that created this session, when spawned over the peer proxy. */
  createdByPeerId?: string;
  remote?: { peerId: string; sessionId: string };
  locked?: boolean;
  /** No input reaches it; drives the ❄ toggle's on state and the hatched row. */
  frozen?: boolean;
  /** Closing: saving its memories first. Hatched like frozen, with a big X. */
  retiringAt?: number;
  /** Epoch ms of the last prompt (timer tooltip, cache fade). */
  lastPromptAt?: number;
  lastUserPromptAt?: number;
  lastUserPromptSource?: UserPromptSource;
  /** Keep-warm is on until switched off. */
  keepWarm?: boolean;
  eta?: SessionEta;
  mission?: SessionMission;
}

export type SessionCardFocusColumn = 0 | 1 | 2 | 3 | 4 | 5;

export interface SessionCardProps {
  session: SessionCardSession;
  navIndex: number;
  sessionState: string;
  activityLevel: string;
  displayName: string;
  artifactCount: number;
  unreadChatCount: number;
  /** Open todos left; the chip shows the count and hovers the items. */
  todos?: readonly SessionTodo[];
  /** G8: consecutive Stop-hook auto-continues in flight. 0 = no active loop. */
  loopContinues: number;
  /** Subagents this session is waiting on. 0 = none. */
  pendingSubagents: number;
  /**
   * Peer rows have no timers of their own to show. Everything a timer needs
   * (`createdAt`, `lastPromptAt`, `lastUserPromptAt`, `eta`) rides on `session`:
   * a card is given timestamps, never ticking text, so a tick re-renders the
   * clock spans and not the list.
   */
  hideTimers?: boolean;
  workingPlanLabel: string;
  workingPlanTooltip: string;
  isActive: boolean;
  isFocused: boolean;
  focusColumn: SessionCardFocusColumn;
  isEditing: boolean;
  scheduledAt?: string | null;
  scheduledTaskIndicatorEnabled?: boolean;
  /** The session's terminal is in a grid window; this row is a placeholder for it. */
  isInGrid?: boolean;
  /** Which grid, for the "Grid N" pill. */
  gridNumber?: number | null;
  /** Ticked for "Open grid". */
  selected?: boolean;
  /** Select mode: something is ticked, so every row shows a checkbox gutter. */
  selecting?: boolean;
  llmNotifications?: ReadonlyArray<{ id: string; title: string; content: string; createdAt?: number; kind?: 'note' }>;
  flashEntry?: { phase: 'pulse' | 'solid' } | null;
  shortcutKey?: number | null;
  /**
   * Nesting level of the row. Indents the info cell by `depth` × 12px
   * (`--session-row-indent`); the preview cell never moves, so previews stay
   * left- and width-aligned down the whole list. Default 0.
   */
  depth?: number;
  /** Set when the row is a factory member: role tag, manager twisty, enforcement warning. */
  factoryRow?: FactoryRowMeta | null;
  /** Reads this row's passive PTY tail; null/absent = no preview. */
  previewSource?: ((sessionId: string) => string[]) | null;
  /**
   * For a row that has no terminal to tail (a peer's unattached session, a
   * factory manager) while the list previews: the preview cell stays, holding
   * this text, so the column keeps its edge on every row.
   */
  previewPlaceholder?: string;
  /** True briefly after a message envelope lands on this row. */
  messageLanded?: boolean;
  readOnly?: boolean;
  stateReadOnly?: boolean;
  interactionDisabled?: boolean;
  stale?: boolean;
}

// --- Constants ---

const STATE_LABELS: Record<string, string> = {
  implementing: '🔨 Implementing',
  waiting: '⏳ Waiting',
  planning: '🧠 Planning',
  completed: '🎉 Completed',
  idle: '💤 Idle',
};

// --- Props & Emits ---

const props = defineProps<SessionCardProps>();

const scheduledTaskIndicators = useScheduledTaskIndicatorsStore();
const scheduledTaskTooltip = computed(() => props.scheduledTaskIndicatorEnabled === false
  ? null
  : scheduledTaskIndicators.tooltipFor(props.session.id));

const canOpenSessionMenu = computed(() => !props.isEditing && !props.readOnly);

const emit = defineEmits<{
  click: [sessionId: string];
  commitRename: [sessionId: string, newName: string];
  cancelRename: [];
  close: [sessionId: string, displayName: string];
  stateChange: [sessionId: string, newState: string];
  showArtifacts: [sessionId: string];
  cancelSchedule: [sessionId: string];
  dismissNotification: [notificationId: string];
  dismissSessionNotifications: [sessionId: string];
  /** Ctrl+click, Shift+click or a checkbox: change the selection, not the active session. */
  select: [sessionId: string, mode: 'toggle' | 'range'];
  /** ▸/▾ on a factory manager row: expand or collapse its subtree only. */
  toggleMember: [sessionId: string];
}>();

const ENFORCEMENT_LABEL = { partial: 'Partial', none: 'None' } as const;

// --- Timer tooltip: clarify the ambiguous elapsed label with absolute times ---

function formatClockTime(ts?: number): string {
  return ts ? new Date(ts).toLocaleString() : '—';
}

const timerTooltip = computed(() => {
  const created = formatClockTime(props.session.createdAt);
  const lastActive = props.activityLevel === 'active'
    ? 'now (active)'
    : formatClockTime(props.session.lastActiveAt);
  const lastPrompt = formatClockTime(props.session.lastPromptAt);
  return `Time since last prompt\nLast prompt: ${lastPrompt}\nCreated: ${created}\nLast active: ${lastActive}`;
});

const userPromptTimerTooltip = computed(() => {
  const source = props.session.lastUserPromptSource;
  const at = props.session.lastUserPromptAt;
  const origin = source === 'phone' ? 'phone' : source === 'chat' ? 'desktop Chat' : 'terminal';
  return `Time since your last submitted prompt from ${origin}${at !== undefined ? `\nSubmitted: ${formatClockTime(at)}` : ''}`;
});

/** Since when the age clock counts: the last prompt, else the spawn. */
const elapsedSince = computed(() => props.hideTimers ? undefined : props.session.lastPromptAt ?? props.session.createdAt);
/** Only a prompt with a known origin gets its own clock. */
const userPromptSince = computed(() =>
  props.session.lastUserPromptSource ? props.session.lastUserPromptAt : undefined);

// --- Prompt-cache fade: the fill drains over the CLI's cache timer ---
// A CSS animation with a negative delay starts part-way through, so the fill
// matches the session's age on render; keying the element on lastPromptAt
// restarts it on every new prompt. No per-second re-render needed.
const fadeStyle = computed(() => {
  const at = props.session.lastPromptAt;
  if (at === undefined) return null;
  const cli = resolveCliTypeRecord(props.session.cliType) ?? undefined;
  const durationMs = expireAfterMs(cli);
  if (durationMs === Infinity) return null;
  return { animationDuration: `${durationMs}ms`, animationDelay: `${-(Date.now() - at)}ms` };
});

// --- Local state ---

const renameInput = ref<HTMLInputElement | null>(null);
const dropdownOptionRefs = ref<HTMLElement[]>([]);
const stateBtnRef = ref<HTMLElement | null>(null);
const dropdownRef = ref<HTMLElement | null>(null);
const infoRef = ref<HTMLElement | null>(null);
/** Viewport coordinates of the open state dropdown; null until measured. */
const dropdownPos = ref<{ top: number; right: number } | null>(null);
// Rename editing is exclusive, so the draft and caret belong to the one active card.
const stateDropdownOpen = computed(() => sessionsState.stateDropdownSessionId === props.session.id);

onBeforeUnmount(() => {
  if (sessionsState.stateDropdownSessionId === props.session.id) {
    sessionsState.stateDropdownSessionId = null;
  }
});

function toggleStateDropdown(): void {
  if (stateDropdownOpen.value) {
    sessionsState.stateDropdownSessionId = null;
    return;
  }

  const activeIndex = VALID_SESSION_STATES.findIndex(value => value === props.sessionState);
  sessionsState.stateDropdownFocusIndex = activeIndex >= 0 ? activeIndex : 0;
  sessionsState.stateDropdownSessionId = props.session.id;
}

function syncRenameSelection(event: Event): void {
  const input = event.target as HTMLInputElement;
  sessionsState.renameSelectionStart = input.selectionStart ?? 0;
  sessionsState.renameSelectionEnd = input.selectionEnd ?? sessionsState.renameSelectionStart;
}

// Auto-focus rename input when editing begins
watch(() => props.isEditing, async (editing) => {
  if (editing) {
    sessionsState.renameDraft = props.session.name;
    sessionsState.renameSelectionStart = 0;
    sessionsState.renameSelectionEnd = props.session.name.length;
    await nextTick();
    renameInput.value?.focus();
    renameInput.value?.select();
  }
}, { immediate: true });

watch(() => [sessionsState.renameSelectionStart, sessionsState.renameSelectionEnd] as const,
  ([start, end]) => {
    if (!props.isEditing) return;
    renameInput.value?.setSelectionRange(start, end);
  },
  { flush: 'post' },
);

// The dropdown is position:fixed. Left at its static position it would sit where the
// row would be if the list were unscrolled, so it is placed from the button's rect.
watch(stateDropdownOpen, async open => {
  if (!open) { dropdownPos.value = null; return; }
  await nextTick();
  const anchor = (stateBtnRef.value ?? infoRef.value)?.getBoundingClientRect();
  if (!anchor) return;
  dropdownPos.value = placeDropdown(
    anchor,
    dropdownRef.value?.offsetHeight ?? 0,
    { width: window.innerWidth, height: window.innerHeight },
  );
}, { immediate: true });

watch(() => stateDropdownOpen.value ? sessionsState.stateDropdownFocusIndex : null,
  async index => {
    if (index === null) return;
    await nextTick();
    dropdownOptionRefs.value[index]?.scrollIntoView?.({ block: 'nearest' });
  },
  { flush: 'post' },
);

// --- Computed ---

// Read inside the card so only this row re-renders when its session's output changes.
const previewLines = computed(() => props.previewSource?.(props.session.id) ?? null);
// Compact lists (previews Off) pass neither, and the row has no preview cell at all.
/** A grid owns its sessions' output, so the main window has no tail to show for them. */
const emptyPreviewText = computed(() => {
  if (!props.isInGrid) return 'No output yet';
  return props.gridNumber ? `Shown in Grid ${props.gridNumber}` : 'Shown in a grid window';
});
const showPreviewCell = computed(() => !!props.previewSource || !!props.previewPlaceholder);


// Flash-attention: pulse (beating) or solid (steady accent) until focused.
const flashClass = computed(() => {
  if (!props.flashEntry) return '';
  return props.flashEntry.phase === 'solid' ? 'flash-solid' : 'flash-pulse';
});
// Rows tied to another Helm share one tint: sessions a peer opened HERE, and
// Remote rows whose CLI actually runs on a peer.
const isPeerCreated = computed(() => !!props.session.createdByPeerId || !!props.session.remote);
const peerTitle = computed(() => {
  if (props.session.remote) return `Remote — running on peer: ${props.session.remote.peerId}`;
  return props.session.createdByPeerId ? `Opened by peer: ${props.session.createdByPeerId}` : undefined;
});
const stateLabel = computed(() => STATE_LABELS[props.sessionState] || '💤 Idle');
/** Frozen / locked / scheduled / keep-warm collapse to one icon; the tooltip lists every one that applies. */
const statusInfo = computed(() => rowStatusIcons({
  frozen: props.session.frozen,
  locked: props.session.locked,
  scheduledTooltip: scheduledTaskTooltip.value,
  keepWarm: props.session.keepWarm,
}));
const statusTitle = computed(() => {
  const { all } = statusInfo.value;
  return all.length === 1 ? all[0]!.title : all.map(s => `${s.icon} ${s.title}`).join('\n');
});

// --- Chips: line 1 shows at most two; the rest are folded into "+N" ---

const notificationCount = computed(() => props.llmNotifications?.length ?? 0);
const notificationsOpen = ref(false);
// A cleared stack closes the carousel, so the next arrival starts collapsed again.
watch(notificationCount, count => { if (count === 0) notificationsOpen.value = false; });

const chipPlan = computed(() => planRowChips({
  notifications: notificationCount.value > 0,
  unread: props.unreadChatCount > 0,
  scheduled: !!props.scheduledAt,
  todos: (props.todos?.length ?? 0) > 0,
  subagents: props.pendingSubagents > 0,
  loop: props.loopContinues > 0,
  artifacts: props.artifactCount > 0,
}));

const CHIP_SUMMARY: Record<string, () => string> = {
  notifications: () => `🔔 ${notificationCount.value} notification${notificationCount.value === 1 ? '' : 's'}`,
  unread: () => `${props.unreadChatCount} new Chat messages`,
  scheduled: () => `⏰ Resume scheduled: ${props.scheduledAt}`,
  todos: () => `${props.todos?.length ?? 0} todos left`,
  subagents: () => `🔥 ${props.pendingSubagents} subagent${props.pendingSubagents === 1 ? '' : 's'} working`,
  loop: () => `🔁 Loop driving: ${props.loopContinues} auto-continues`,
  artifacts: () => `📄 ${props.artifactCount} artifact${props.artifactCount === 1 ? '' : 's'}`,
};
const overflowSummary = computed(() => chipPlan.value.overflow.map(key => CHIP_SUMMARY[key]!()).join('\n'));

/** Everything the row does not show on its two lines, for the native hover tooltip. */
const rowTooltip = computed(() => {
  const lines: string[] = [];
  if (peerTitle.value) lines.push(peerTitle.value);
  if (props.isInGrid) lines.push(props.gridNumber ? `▦ Shown in Grid ${props.gridNumber}` : '▦ Shown in a grid window');
  lines.push(`State: ${stateLabel.value}`);
  for (const status of statusInfo.value.all) lines.push(`${status.icon} ${status.title}`);
  if (chipPlan.value.overflow.length) lines.push(overflowSummary.value);
  if (props.workingPlanLabel) lines.push(props.workingPlanTooltip || props.workingPlanLabel);
  // The timer slot and the ^N hint hide when the info cell is squeezed, so the tooltip
  // carries them. Nothing here ticks: the live ETA/age text lives in the timer itself.
  if (props.session.eta) lines.push(describeEta(props.session.eta));
  lines.push(timerTooltip.value);
  if (userPromptSince.value !== undefined) lines.push(userPromptTimerTooltip.value);
  if (props.shortcutKey != null) lines.push(`Jump to this session: ^${props.shortcutKey}`);
  return lines.join('\n');
});

/** The non-idle state as a small flag on line 2; the button that changes it lives in the hover actions. */
const stateFlag = computed(() => props.sessionState && props.sessionState !== 'idle' ? stateLabel.value : '');
const stateIcon = computed(() => stateLabel.value.split(' ')[0] ?? '');

/** The selected row gets a third line for everything that did not fit above. */
const showExtras = computed(() =>
  props.isActive && (chipPlan.value.overflow.length > 0 || !!props.workingPlanLabel || userPromptSince.value !== undefined),
);

// A flash on a row with no other cue still has to read: the chips go outline-only while flashing.
const isFlashing = computed(() => !!props.flashEntry);

/**
 * Keyboard focus inside the strip keeps it visible. :focus-within would also hold
 * it open after a mouse click (the clicked button keeps focus until blur), so the
 * browser's own :focus-visible heuristic decides: true for Tab, false for a click.
 */
const actionsKeyboardFocus = ref(false);
function onActionsFocusIn(event: FocusEvent): void {
  try {
    actionsKeyboardFocus.value = (event.target as HTMLElement).matches(':focus-visible');
  } catch {
    actionsKeyboardFocus.value = false;
  }
}

/** The state dropdown and the session menu pin the hover actions open while they are showing. */
const actionsPinned = computed(() =>
  stateDropdownOpen.value
  || (contextMenu.visible && contextMenu.mode === 'session' && contextMenu.sourceSessionId === props.session.id),
);

/** The row's own line: the mission when set, else the CLI's terminal title. */
const metaText = computed(() => {
  const mission = props.session.mission?.text.trim();
  if (mission) return mission;
  const title = props.session.title?.trim();
  return title && title !== props.displayName ? title : '';
});
// --- Runtime group badge + drag ---

const { groups: runtimeGroups } = useRuntimeGroups();
const { beginDrag, endDrag } = useSessionDrag();

/**
 * The runtime group this session belongs to (null when ungrouped). Drives the
 * `grouped` card class and drag behaviour — the card sits under its group header,
 * so it deliberately does NOT render a redundant group badge.
 */
const runtimeGroup = computed(() =>
  runtimeGroups.value.find(g => g.sessionIds.includes(props.session.id)) ?? null,
);

const isDragging = ref(false);

function onDragStart(e: DragEvent): void {
  beginDrag(props.session.id);
  isDragging.value = true;
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', props.session.id);
  }
}

function onDragEnd(): void {
  endDrag();
  isDragging.value = false;
}

// Column focus helpers
function colClass(col: number): string {
  return props.isFocused && props.focusColumn === col ? 'card-col-focused' : '';
}

// --- Clipboard copy-id ---

const copied = ref(false);
const sessionRef = computed(
  () => formatHelmRef('session', { label: props.session.name, meta: getCliDisplayName(props.session.cliType), id: props.session.id }),
);

async function copyId(): Promise<void> {
  try {
    await navigator.clipboard.writeText(sessionRef.value);
    copied.value = true;
    setTimeout(() => { copied.value = false; }, 1200);
  } catch {
    console.warn('[SessionCard] clipboard write failed');
  }
}

/** 📝: the note joins the row's notification carousel as its newest entry. */
async function addNote(): Promise<void> {
  const values = await showFormModal(`Note for ${props.displayName}`, [{ key: 'note', label: 'Note', type: 'multiline' }]);
  const content = values?.note?.trim();
  if (content) useLlmNotificationsStore().add({ sessionId: props.session.id, title: 'Note', content, kind: 'note' });
}
const hasUserNote = computed(() => props.llmNotifications?.some(n => n.kind === 'note') ?? false);

// --- Handlers ---

function onRenameKeydown(e: KeyboardEvent): void {
  if (e.key === 'Enter') {
    e.preventDefault();
    e.stopPropagation();
    emit('commitRename', props.session.id, sessionsState.renameDraft);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    emit('cancelRename');
  }
}

function selectState(s: string): void {
  if (sessionsState.stateDropdownSessionId === props.session.id) {
    sessionsState.stateDropdownSessionId = null;
  }
  emit('stateChange', props.session.id, s);
}

function onCardClick(e: MouseEvent): void {
  if (props.interactionDisabled) return;
  const sessionId = (e.currentTarget as HTMLElement).getAttribute('data-session-id');
  if (!sessionId) return;
  // Modified clicks edit the selection; a plain click still switches the session.
  if (!props.readOnly && (e.ctrlKey || e.metaKey)) { emit('select', sessionId, 'toggle'); return; }
  if (!props.readOnly && e.shiftKey && props.selecting) { emit('select', sessionId, 'range'); return; }
  emit('click', sessionId);
}

</script>

<template>
  <div
    class="session-card"
    :class="[{ active: isActive, focused: isFocused, 'in-grid': isInGrid, selected: selected, selecting: selecting, dragging: isDragging, grouped: !!runtimeGroup, 'peer-created': isPeerCreated, 'message-landed': messageLanded, 'user-noted': hasUserNote, frozen: session.frozen, retiring: session.retiringAt !== undefined, 'peer-stale': stale, 'interaction-disabled': interactionDisabled, 'actions-pinned': actionsPinned }, flashClass]"
    :style="{ '--row-depth': depth ?? 0 }"
    :data-session-id="session.id"
    :data-nav-index="navIndex"
    :draggable="!isEditing && !readOnly && !interactionDisabled && !factoryRow"
    @click="onCardClick"
    @contextmenu="onCardContextMenu"
    @dragstart="onDragStart"
    @dragend="onDragEnd"
  >
    <!-- Select mode: every row gets a checkbox gutter, left of the card (outside it, so depth is untouched). -->
    <button
      v-if="selecting && !readOnly"
      type="button"
      class="session-select-gutter"
      :class="{ on: selected }"
      :aria-pressed="selected ? 'true' : 'false'"
      :title="selected ? 'Deselect' : 'Select for Open grid'"
      @click.stop="emit('select', session.id, 'toggle')"
    >
      <svg v-if="selected" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6.2 5 8.6 9.5 3.4" /></svg>
    </button>
    <!-- Info cell: the bordered, tinted card. Depth indents this cell and nothing else. -->
    <div ref="infoRef" class="session-card__info" :title="rowTooltip">
      <span v-if="fadeStyle" :key="session.lastPromptAt" class="session-prompt-fade" :style="fadeStyle" />

      <!-- Line 1: dot, name, at most two chips, one status icon, ETA or age. -->
      <div class="session-name-line" :class="{ 'session-name-line--busy': chipPlan.shown.length > 0 || !!statusInfo.primary }">
        <button
          v-if="factoryRow?.collapsible"
          type="button"
          class="session-factory-twisty"
          :aria-label="factoryRow.collapsed ? 'Expand' : 'Collapse'"
          :title="factoryRow.collapsed ? `Expand (${factoryRow.hiddenCount} hidden)` : 'Collapse'"
          @click.stop="emit('toggleMember', session.id)"
        >{{ factoryRow.collapsed ? '▸' : '▾' }}</button>
        <ContextRing
          :activity-level="activityLevel"
          :cli-type="session.cliType"
          :context-usage="session.contextUsage"
          :quota-usage="session.quotaUsage"
          :context-history="session.contextHistory"
        />

        <template v-if="isEditing">
          <input
            ref="renameInput"
            v-model="sessionsState.renameDraft"
            class="session-rename-input"
            type="text"
            maxlength="50"
            placeholder="Enter name..."
            @input="syncRenameSelection"
            @select="syncRenameSelection"
            @keydown="onRenameKeydown"
          />
          <button class="session-rename-save" title="Save (Enter)" @click.stop="emit('commitRename', session.id, sessionsState.renameDraft)">✓</button>
          <button class="session-rename-cancel" title="Cancel (Escape)" @click.stop="emit('cancelRename')">×</button>
        </template>
        <template v-else>
          <span v-if="shortcutKey != null" class="session-jump-key">^{{ shortcutKey }}</span>
          <FactoryRoleTag v-if="factoryRow" :role="factoryRow.role" />
          <span class="session-name">{{ displayName }}</span>
          <span
            v-if="factoryRow?.enforcement"
            class="session-factory-warning"
            :title="`Role enforcement: ${ENFORCEMENT_LABEL[factoryRow.enforcement]} on this CLI`"
          >⚠ {{ ENFORCEMENT_LABEL[factoryRow.enforcement] }}</span>
          <span v-if="isInGrid" class="session-grid-pill" :title="gridNumber ? `Shown in Grid ${gridNumber}` : 'Shown in a grid window'">
            <svg viewBox="0 0 12 12" aria-hidden="true"><rect x="1.5" y="1.5" width="3.6" height="3.6" rx=".6" /><rect x="6.9" y="1.5" width="3.6" height="3.6" rx=".6" /><rect x="1.5" y="6.9" width="3.6" height="3.6" rx=".6" /><rect x="6.9" y="6.9" width="3.6" height="3.6" rx=".6" /></svg>
            {{ gridNumber ? `Grid ${gridNumber}` : 'Grid' }}
          </span>

          <SessionRowChips
            :keys="chipPlan.shown"
            :notification-count="notificationCount"
            :notifications-open="notificationsOpen"
            :unread-chat-count="unreadChatCount"
            :scheduled-at="scheduledAt"
            :todos="todos ?? []"
            :pending-subagents="pendingSubagents"
            :loop-continues="loopContinues"
            :artifact-count="artifactCount"
            :flashing="isFlashing"
            @toggle-notifications="notificationsOpen = !notificationsOpen"
            @show-artifacts="emit('showArtifacts', session.id)"
            @cancel-schedule="emit('cancelSchedule', session.id)"
          />
          <Badge
            v-if="chipPlan.overflow.length"
            size="count"
            class="session-chip-more"
            tone="neutral"
            :title="overflowSummary"
          >+{{ chipPlan.overflow.length }}</Badge>

          <span
            v-if="statusInfo.primary"
            class="session-status-icon"
            :class="{ 'session-status-scheduled-task': statusInfo.primary.key === 'scheduled' }"
            :title="statusTitle"
          >{{ statusInfo.primary.icon }}</span>

          <button
            v-if="readOnly"
            class="session-attach-btn"
            type="button"
            :disabled="interactionDisabled"
            :title="stale ? 'Peer offline — this snapshot is stale' : 'Attach this session'"
            @click.stop="emit('click', session.id)"
          >{{ interactionDisabled ? 'Offline' : 'Attach' }}</button>

          <!-- One time slot: the ETA when one is set, else the time since the last prompt. -->
          <EtaTimer v-if="session.eta" :eta="session.eta" />
          <span v-else-if="elapsedSince !== undefined" class="session-timer session-timer-with-icon" :title="timerTooltip">
            <svg class="session-timer-icon" viewBox="0 0 20 20" aria-hidden="true">
              <circle cx="10" cy="10" r="7.25" />
              <path d="M10 5.5v4.7l3 1.8" />
            </svg>
            <ElapsedClock :since="elapsedSince" />
          </span>

          <!-- Hover / keyboard / gamepad focus only; the row stays quiet otherwise. -->
          <div
            class="session-actions"
            :class="{ 'session-actions--pinned': actionsPinned || actionsKeyboardFocus }"
            @focusin="onActionsFocusIn"
            @focusout="actionsKeyboardFocus = false"
          >
            <!-- First toolbar button: tick this row for Open grid (select mode shows a gutter instead). -->
            <button
              v-if="!readOnly && !selecting"
              type="button"
              class="session-select-box"
              title="Select for Open grid (Ctrl+click)"
              aria-label="Select for Open grid"
              @click.stop="emit('select', session.id, 'toggle')"
            ><svg viewBox="0 0 12 12" aria-hidden="true"><rect x="1.75" y="1.75" width="8.5" height="8.5" rx="1.5" /></svg></button>
            <button
              v-if="!readOnly && !stateReadOnly"
              ref="stateBtnRef"
              class="session-state-btn"
              :class="colClass(1)"
              :title="stateLabel"
              :aria-label="stateLabel"
              @click.stop="toggleStateDropdown"
            >{{ stateIcon }}</button>
            <button
              class="session-copy-id"
              :title="copied ? 'Copied!' : 'Copy session id'"
              @click.stop="copyId"
            >{{ copied ? '✓' : '🔗' }}</button>
            <button class="session-note" title="Add a note to this session" aria-label="Add a note" @click.stop="addNote">📝</button>
            <!-- Kebab: the session's own actions (rename, lock, freeze, keep warm, compact, clone, switch). -->
            <button
              v-if="canOpenSessionMenu"
              class="session-kebab"
              :class="colClass(2)"
              :title="`Actions for ${displayName}`"
              aria-haspopup="menu"
              :aria-expanded="contextMenu.visible && contextMenu.mode === 'session' && contextMenu.sourceSessionId === props.session.id"
              @click.stop="openSessionMenu"
            >⋮</button>
            <button
              v-if="!readOnly"
              class="session-close"
              :class="colClass(3)"
              :title="session.locked ? `${displayName} is locked` : `Close ${displayName}`"
              :disabled="session.locked"
              @click.stop="emit('close', session.id, displayName)"
            >✕</button>
          </div>
        </template>
      </div>

      <!-- Fixed, placed from the state button's rect (see the watch above); hidden until measured. -->
      <div
        v-if="!readOnly && stateDropdownOpen"
        ref="dropdownRef"
        class="session-state-dropdown"
        :style="dropdownPos ? { top: `${dropdownPos.top}px`, right: `${dropdownPos.right}px` } : { visibility: 'hidden' }"
      >
        <button
          v-for="(s, i) in VALID_SESSION_STATES"
          :key="s"
          ref="dropdownOptionRefs"
          class="session-state-option"
          :class="{ active: s === sessionState, 'dropdown-focused': i === sessionsState.stateDropdownFocusIndex }"
          @click.stop="selectState(s)"
        >{{ STATE_LABELS[s] || s }}</button>
      </div>

      <!-- Line 2: mission, else the CLI's terminal title. One line, ellipsis, no scrolling. -->
      <div v-if="metaText || stateFlag" class="session-meta-line">
        <span
          v-if="stateFlag"
          class="session-state-flag"
          :class="{ 'session-state-btn--readonly': stateReadOnly }"
          :title="stateFlag"
          :aria-label="stateFlag"
        >{{ stateIcon }}</span>
        <span v-if="metaText" class="session-meta" :title="metaText">{{ metaText }}</span>
      </div>

      <!-- Line 3, selected row only: what did not fit above. -->
      <div v-if="showExtras" class="session-extras">
        <SessionRowChips
          :keys="chipPlan.overflow"
          :notification-count="notificationCount"
          :notifications-open="notificationsOpen"
          :unread-chat-count="unreadChatCount"
          :scheduled-at="scheduledAt"
          :todos="todos ?? []"
          :pending-subagents="pendingSubagents"
          :loop-continues="loopContinues"
          :artifact-count="artifactCount"
          :flashing="isFlashing"
          @toggle-notifications="notificationsOpen = !notificationsOpen"
          @show-artifacts="emit('showArtifacts', session.id)"
          @cancel-schedule="emit('cancelSchedule', session.id)"
        />
        <span v-if="workingPlanLabel" class="session-working-plan" :title="workingPlanTooltip">{{ workingPlanLabel }}</span>
        <span
          v-if="userPromptSince !== undefined"
          class="session-timer session-timer-with-icon session-user-prompt-timer"
          :class="`source-${session.lastUserPromptSource}`"
          :title="userPromptTimerTooltip"
        >
          <svg v-if="session.lastUserPromptSource === 'phone'" class="session-timer-icon" viewBox="0 0 20 20" aria-hidden="true">
            <rect x="5" y="2.5" width="10" height="15" rx="2" />
            <path d="M8 5h4M9 14.5h2" />
          </svg>
          <svg v-else-if="session.lastUserPromptSource === 'chat'" class="session-timer-icon" viewBox="0 0 20 20" aria-hidden="true">
            <path d="M3 4.5h14v10H9l-4 3v-3H3z" />
          </svg>
          <svg v-else class="session-timer-icon" viewBox="0 0 20 20" aria-hidden="true">
            <rect x="2.5" y="3.5" width="15" height="13" rx="1.8" />
            <path d="m5.5 7 2.2 2-2.2 2M9.5 11h4" />
          </svg>
          <ElapsedClock :since="userPromptSince" />
        </span>
      </div>

      <!-- Opened from the 🔔 chip; closed by the chip or once the last notification is dismissed. -->
      <NotificationCarousel
        v-if="notificationsOpen && notificationCount > 0"
        :notifications="llmNotifications ?? []"
        :session-id="session.id"
        @dismiss="emit('dismissNotification', $event)"
        @dismiss-all="emit('dismissSessionNotifications', session.id)"
      />

    </div>

    <!-- Preview cell: same left edge and width on every row (CSS gives it a fixed
         share of the ROW, which depth never changes). Wide lists only. -->
    <div v-if="showPreviewCell" class="session-card__preview" aria-hidden="true">
      <!-- Passive PTY tail: read-only, never focused, clicks select the row. -->
      <div v-if="previewLines" class="session-preview">
        <span v-for="(line, index) in previewLines" :key="index" class="session-preview__line">{{ line }}</span>
        <span v-if="previewLines.length === 0" class="session-preview__line">{{ emptyPreviewText }}</span>
      </div>
      <div v-else class="session-preview session-preview--none">{{ previewPlaceholder }}</div>
    </div>
  </div>
</template>

<style scoped>
/* ── Session cards ────────────────────────────────────────── */

/* A row is two cells: the info card, and a preview column. The row — not the
   card — is the full list width, so the preview's share of it is the same on
   every row whatever the card's indent. */
.session-card {
  position: relative;
  display: flex;
  align-items: stretch;
  gap: var(--spacing-sm);
  flex: 0 0 auto;
  cursor: pointer;
}
/* An open state dropdown or session menu must stay above the rows painted after it. */
.session-card.actions-pinned { z-index: 5; }

.session-card__info {
  position: relative;
  isolation: isolate;
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1 1 0;
  min-width: 0;
  /* Depth shrinks this cell from the left; the preview cell is untouched. */
  margin-left: calc(var(--row-depth, 0) * var(--session-row-indent, 12px));
  /* The cell can be squeezed (preview column, depth) with chips on line 1; it
     sheds the least valuable items by ITS width, below. */
  container: session-row / inline-size;
  padding: var(--spacing-xs) var(--spacing-sm);
  border-radius: var(--radius-md, 8px);
  border: 1px solid transparent;
  transition: all 0.15s;
}
.session-card:hover .session-card__info,
.session-card.focused .session-card__info { background: var(--bg-tertiary); }
.session-card.active .session-card__info {
  border-color: var(--accent);
  background: var(--bg-hover);
  /* 3px ring (1px border + 2px inset) plus an outer glow: selection must read at a glance. */
  box-shadow: inset 0 0 0 2px var(--accent), 0 0 12px 2px color-mix(in srgb, var(--accent) 55%, transparent);
}
.session-card.in-grid .session-card__info {
  border-style: dashed;
  border-color: #555;
}
.session-card.in-grid:hover .session-card__info,
.session-card.in-grid.focused .session-card__info {
  background: var(--bg-tertiary);
}
.session-card.in-grid.active .session-card__info,
.session-card.in-grid.active:hover .session-card__info,
.session-card.in-grid.active.focused .session-card__info {
  border-color: var(--accent);
  background: var(--bg-hover);
}
/* Ticked for Open grid: a full thin accent border and a tint, never a side stripe. */
.session-card.selected .session-card__info,
.session-card.selected:hover .session-card__info,
.session-card.selected.focused .session-card__info {
  background: var(--accent-tint);
  border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
}
.session-card.selected.active .session-card__info { border-color: var(--accent); }

.session-grid-pill {
  display: inline-flex; align-items: center; gap: 3px; font-size: 10px; padding: 0 6px; border-radius: 9px;
  border: 1px solid #444; color: var(--text-secondary); line-height: 14px; flex: none;
}
.session-grid-pill svg { width: 9px; height: 9px; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linejoin: round; }

/* The checkbox gutter of select mode: left of the card, centred on the row. */
.session-select-gutter {
  align-self: center; flex: none; width: 16px; height: 16px; padding: 0; display: inline-grid; place-items: center;
  border-radius: 4px; border: 1.5px solid var(--text-dim); background: var(--bg-primary);
  color: var(--accent-contrast); cursor: pointer;
}
.session-select-gutter.on { background: var(--accent); border-color: var(--accent); }
.session-select-gutter svg { width: 10px; height: 10px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
/* The same box as the first hover-toolbar button. */
.session-select-box svg { width: 12px; height: 12px; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linejoin: round; display: block; }

/* Sessions opened on this machine by a remote Fleet peer. The tint holds through
   hover/focus/active so the remote origin is never ambiguous — active keeps its
   accent BORDER as the selection cue. Declared before the flash-attention block
   so a flash (a deliberate grab-the-user signal) still wins while it runs. */
.session-card.peer-created .session-card__info,
.session-card.peer-created:hover .session-card__info,
.session-card.peer-created.focused .session-card__info,
.session-card.peer-created.active .session-card__info {
  background: var(--peer-session-bg, #1b2b3f) !important;
}
.session-card.peer-created:hover .session-card__info,
.session-card.peer-created.focused .session-card__info {
  background: var(--peer-session-bg-hover, #22374f) !important;
}
.session-card.peer-created.active .session-card__info,
.session-card.peer-created.active:hover .session-card__info,
.session-card.peer-created.active.focused .session-card__info {
  background: var(--bg-hover) !important;
}

/* Flash attention — beats between the resting bg and the app theme accent for
   15s (flash-pulse), then holds the accent (flash-solid) until the session is
   focused. Colour comes straight from the app's --accent / --accent-contrast
   tokens, so the flash matches the app theme regardless of the OS accent.

   The beat is DISCRETE, not a smooth interpolation: background + text switch
   together at flat plateaus so every rendered frame lands on one of two
   guaranteed-contrast surfaces (dark bg + light text, or accent + paired text).
   Smoothly cross-fading fg and bg would collapse contrast mid-transition. */
@keyframes flash-beat {
  0%,   49% { background-color: var(--bg-secondary); color: var(--text-primary); }
  50%, 100% { background-color: var(--accent);  color: var(--accent-contrast); }
}
.session-card.flash-pulse .session-card__info {
  animation: flash-beat 1s infinite;
}
.session-card.flash-solid .session-card__info {
  background-color: var(--accent) !important;
  color: var(--accent-contrast);
}
/* Force textual and icon descendants onto the flash colour. Badge, TodoBadge, ContextRing,
   and NotificationCarousel render their own scoped DOM, so deep is required. */
.session-card.flash-pulse .session-card__info :deep(:where(span, button, input, .session-name)),
.session-card.flash-solid .session-card__info :deep(:where(span, button, input, .session-name)) {
  color: inherit !important;
}
/* Keep ContextRing’s inline-coloured activity dot readable during a flash. Its inner DOM
   has a child scope id, so deep reaches only that dot. */
.session-card.flash-pulse .session-card__info :deep(.context-ring__dot),
.session-card.flash-solid .session-card__info :deep(.context-ring__dot) {
  box-shadow: 0 0 0 1px var(--accent-contrast);
}

/* ── Line 1: dot, name, chips, status, time ───────────────── */

.session-name-line {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-width: 0;
}
.session-card .session-name { flex: 1 1 auto; min-width: 0; font-size: var(--font-size-md); font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: inherit; }

.session-timer {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  white-space: nowrap;
  flex: 0 0 auto;
}
.session-timer-with-icon {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.session-timer-icon {
  display: block;
  width: 14px;
  height: 14px;
  flex: 0 0 auto;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.session-user-prompt-timer.source-phone .session-timer-icon { color: #d0b8f5; }
.session-user-prompt-timer.source-terminal .session-timer-icon { color: #9de0d4; }
.session-user-prompt-timer.source-chat .session-timer-icon { color: #d0b8f5; }
.session-eta-timer--late { color: var(--warning, #b58900); }

/* The one status icon that survives the collapse; the tooltip lists the rest. */
.session-status-icon {
  flex: 0 0 auto;
  font-size: var(--font-size-sm);
  cursor: help;
}

.session-jump-key {
  display: inline-flex;
  align-items: center;
  background: rgba(var(--accent-rgb), 0.08);
  border: 1px solid rgba(var(--accent-rgb), 0.25);
  border-radius: 3px;
  padding: 0 4px;
  font-size: var(--font-size-xs);
  font-weight: 600;
  font-family: monospace;
  color: rgba(var(--accent-rgb), 0.6);
  line-height: 1.5;
  flex-shrink: 0;
  justify-content: center;
}

.session-attach-btn {
  flex: 0 0 auto;
  background: none;
  border: 1px solid var(--border);
  color: var(--text-secondary);
  font-size: var(--font-size-xs);
  cursor: pointer;
  padding: 1px 6px;
  border-radius: var(--radius-sm);
}
.session-attach-btn:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }

/* A squeezed info cell (a wide list's preview column leaves ~210px at the 420px
   breakpoint; nesting takes more) drops what the tooltip repeats, so the name
   never shrinks to a stub. A plain row keeps its time; a row that already spends
   line 1 on chips or a status icon gives the time up first. Each item is in the
   row tooltip. */
@container session-row (max-width: 230px) {
  .session-jump-key { display: none; }
  .session-name-line--busy > .session-timer { display: none; }
  .session-name-line .session-timer-icon { display: none; }
}
@container session-row (max-width: 180px) {
  .session-name-line > .session-timer { display: none; }
}

/* ── Hover / focus actions ────────────────────────────────── */

/* A small toolbar floating over the right end of line 1, so revealing it never
   shifts the row. It paints its own surface rather than fading into the row's:
   the row can be tinted (noted, peer, frozen hatch, flashing) and no single fade
   matches all of those. */
.session-actions {
  position: absolute;
  right: 0;
  top: 50%;
  transform: translateY(-50%);
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 0 2px;
  background: var(--bg-secondary);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.45);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.1s;
}
.session-card:hover .session-actions,
.session-card.focused .session-actions,
.session-actions--pinned {
  opacity: 1;
  pointer-events: auto;
}
/* A flash recolours every button to the flash text colour; the toolbar keeps its own surface. */
.session-card.flash-pulse .session-card__info .session-actions button,
.session-card.flash-solid .session-card__info .session-actions button {
  color: var(--text-primary) !important;
}

.session-kebab,
.session-state-btn,
.session-close,
.session-copy-id,
.session-select-box,
.session-note {
  background: none;
  border: none;
  color: var(--text-primary);
  font-size: var(--font-size-sm);
  cursor: pointer;
  padding: 1px 4px;
  border-radius: var(--radius-sm);
  flex-shrink: 0;
  transition: color 0.2s, background 0.2s;
}
.session-kebab { font-weight: 700; }
.session-kebab:hover,
.session-copy-id:hover,
.session-select-box:hover,
.session-note:hover,
.session-state-btn:hover { color: var(--accent); background: rgba(100, 150, 255, 0.1); }
.session-kebab.card-col-focused,
.session-state-btn.card-col-focused {
  background: var(--accent);
  color: var(--accent-contrast);
}
.session-close:hover {
  color: var(--danger);
  background: rgba(255, 68, 68, 0.1);
}
.session-close.card-col-focused {
  background: rgba(255, 80, 80, 0.2);
  color: var(--danger);
}
.session-close:disabled { opacity: 0.4; cursor: not-allowed; }

/* State dropdown: fixed (the list's scroll box cannot clip it), at coordinates from the script. */
.session-state-dropdown {
  position: fixed;
  background: #2a2a2a;
  border: 1px solid #555;
  border-radius: 6px;
  padding: 4px 0;
  z-index: 200;
  min-width: 150px;
  box-shadow: 0 4px 12px rgba(0,0,0,0.4);
}
.session-state-option {
  display: block;
  width: 100%;
  background: none;
  border: none;
  color: #ccc;
  font-size: var(--font-size-sm);
  padding: 6px 12px;
  cursor: pointer;
  text-align: left;
}
.session-state-option:hover,
.session-state-option:focus,
.session-state-option.dropdown-focused {
  background: rgba(255, 255, 255, 0.1);
  outline: none;
}
.session-state-option.active { color: var(--accent); }

/* Rename edit mode input and buttons */
.session-rename-input {
  flex: 1;
  min-width: 0;
  background: var(--bg-secondary);
  border: 1px solid var(--accent);
  border-radius: var(--radius-sm);
  padding: 2px 6px;
  font-size: var(--font-size-sm);
  font-family: inherit;
  color: var(--text-primary);
  outline: none;
}
.session-rename-input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px rgba(79, 195, 247, 0.2);
}
.session-rename-save,
.session-rename-cancel {
  background: none;
  border: none;
  font-size: var(--font-size-md);
  cursor: pointer;
  padding: 2px 6px;
  border-radius: var(--radius-sm);
  flex-shrink: 0;
  transition: background 0.2s, color 0.2s;
}
.session-rename-save { color: #4cc94c; }
.session-rename-save:hover {
  background: rgba(76, 201, 76, 0.15);
  color: #5dd95d;
}
.session-rename-cancel { color: var(--text-secondary); }
.session-rename-cancel:hover {
  background: rgba(255, 68, 68, 0.1);
  color: var(--danger);
}

/* ── Line 2: mission / terminal title ─────────────────────── */

.session-meta-line {
  display: flex;
  align-items: center;
  gap: var(--spacing-xs);
  min-width: 0;
}
.session-state-flag { flex: 0 0 auto; font-size: var(--font-size-sm); cursor: help; }
/* One line, clipped with an ellipsis — never a scrolling marquee. */
.session-card .session-meta {
  flex: 1 1 auto;
  min-width: 0;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* ── Line 3 (selected row) ────────────────────────────────── */

.session-extras {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  min-width: 0;
}
.session-working-plan {
  display: block;
  flex: 1 1 auto;
  min-width: 0;
  color: var(--text-secondary);
  font-size: var(--font-size-md);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* Prompt-cache fade — a tint that drains to nothing over the CLI's cache
   timer (cacheExpireMinutes). Behind the content, never catching clicks. */
.session-card.interaction-disabled { cursor: default; }
/* A user note holds the row in a solid, steady blue until it is dismissed. */
.session-card.user-noted .session-card__info {
  background: color-mix(in srgb, var(--info) 22%, var(--bg-secondary));
  border-color: var(--info);
}
.session-prompt-fade {
  position: absolute;
  inset: 0;
  z-index: -1;
  border-radius: inherit;
  pointer-events: none;
  background: rgba(255, 255, 255, 0.05);
  animation-name: session-prompt-fade;
  animation-timing-function: linear;
  animation-fill-mode: both;
}
@keyframes session-prompt-fade { to { opacity: 0; } }
/* Frozen — cross-hatched: no input reaches this session. */
.session-card.frozen .session-card__info,
.session-card.retiring .session-card__info {
  background-image: repeating-linear-gradient(45deg, rgba(140, 190, 255, 0.18) 0 6px, transparent 6px 12px);
}
/* Closing — saving its memories first: a big X across the row until it goes. */
.session-card.retiring .session-card__info::after {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 2;
  background:
    linear-gradient(to top right, transparent calc(50% - 2px), var(--danger) calc(50% - 2px), var(--danger) calc(50% + 2px), transparent calc(50% + 2px)),
    linear-gradient(to bottom right, transparent calc(50% - 2px), var(--danger) calc(50% - 2px), var(--danger) calc(50% + 2px), transparent calc(50% + 2px));
  opacity: 0.7;
}

/* ── Preview column ───────────────────────────────────────── */

/* Compact by default. The cell appears once the LIST (the named container on
   .sessions-list, not the window) is wide enough to give it a useful width. */
.session-card__preview {
  display: none;
}
@container session-list (min-width: 420px) {
  .session-card__preview {
    display: flex;
    /* A share of the ROW, identical for every row: the one fixed geometry. */
    flex: 0 0 var(--session-preview-width, 46%);
    width: var(--session-preview-width, 46%);
    min-width: 0;
  }
}

/* Constant mid grey — no fade, no brighter last line. The
   box is at least the configured number of lines tall and stretches to the
   info cell when that is taller. */
.session-preview {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  justify-content: flex-start;
  min-width: 0;
  min-height: calc(var(--session-preview-lines, 3) * 12px + 8px);
  padding: 4px 6px;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-primary);
  font: var(--font-size-xs)/12px var(--font-mono);
  color: var(--text-secondary);
  pointer-events: none;
  user-select: none;
}
.session-preview__line {
  display: block;
  white-space: pre;
  overflow: hidden;
  text-overflow: clip;
}
/* A row with nothing to tail still holds the column, quietly. */
.session-preview--none {
  justify-content: center;
  background: none;
  border-style: dashed;
  font-family: inherit;
  font-size: var(--font-size-sm);
}

/* An envelope just landed here: a short accent flash before the paste shows. */
.session-card.message-landed .session-card__info { animation: session-message-landed 0.6s ease-out; }
@keyframes session-message-landed {
  from { box-shadow: inset 0 0 0 2px var(--accent); }
  to { box-shadow: inset 0 0 0 2px transparent; }
}

/* Natural draggability — whole card, no handle. */
.session-card[draggable='true'] { cursor: grab; }
.session-card[draggable='true']:active { cursor: grabbing; }
.session-card.dragging { opacity: 0.4; }

/* Factory tree: manager twisty and the role-enforcement warning. */
.session-factory-twisty {
  flex: none;
  width: 14px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  cursor: pointer;
}
.session-factory-twisty:hover { color: var(--text-primary); }
.session-factory-warning {
  flex: none;
  padding: 0 var(--spacing-xs);
  border: 1px solid color-mix(in srgb, var(--warning) 45%, transparent);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--warning) 12%, transparent);
  color: var(--warning);
  font-size: var(--font-size-xs);
  white-space: nowrap;
}
</style>
