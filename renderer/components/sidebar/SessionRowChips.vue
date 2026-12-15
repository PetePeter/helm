<script setup lang="ts">
/**
 * SessionRowChips.vue — the chips of one session row, in the order given.
 *
 * Which chips a row may show on its first line is decided by `planRowChips`
 * (see session-row.ts); the row renders this component twice: once with the
 * promoted chips and, on the selected row, once more with the ones that were
 * folded into "+N". One component keeps a chip identical in both places.
 */
import Badge from '../common/Badge.vue';
import TodoBadge from './TodoBadge.vue';
import type { RowChipKey } from '../../session-row.js';
import type { SessionTodo } from '../../../src/types/todo.js';

defineProps<{
  keys: readonly RowChipKey[];
  notificationCount: number;
  notificationsOpen: boolean;
  unreadChatCount: number;
  scheduledAt?: string | null;
  todos: readonly SessionTodo[];
  pendingSubagents: number;
  loopContinues: number;
  artifactCount: number;
  /** The row is flashing for attention (flash_attention); chips outline instead of fill. */
  flashing: boolean;
}>();

const emit = defineEmits<{
  toggleNotifications: [];
  showArtifacts: [];
  cancelSchedule: [];
}>();
</script>

<template>
  <span v-if="keys.length" class="session-chips">
    <template v-for="key in keys" :key="key">
      <!-- Notes and notify_user messages: the carousel opens from this chip, never inline. -->
      <Badge
        v-if="key === 'notifications'"
        as="button"
        size="count"
        class="session-notify-chip"
        tone="accent"
        :flashing="flashing"
        :aria-expanded="notificationsOpen"
        :title="`${notificationCount} notification${notificationCount === 1 ? '' : 's'} — click to ${notificationsOpen ? 'close' : 'open'}`"
        @click.stop="emit('toggleNotifications')"
      >🔔{{ notificationCount }}</Badge>

      <Badge
        v-else-if="key === 'unread'"
        size="count"
        class="session-chat-unread"
        tone="accent"
        :flashing="flashing"
        :title="`${unreadChatCount} new Chat messages`"
        :aria-label="`${unreadChatCount} new Chat messages`"
      >{{ unreadChatCount }} new</Badge>

      <!-- Pending schedule chip -->
      <Badge v-else-if="key === 'scheduled'" class="session-schedule-badge" tone="warn" :title="`Resume scheduled: ${scheduledAt}`">
        <span class="session-schedule-text">⏰ {{ scheduledAt }}</span>
        <button
          type="button"
          class="session-schedule-cancel"
          title="Cancel scheduled resume"
          @click.stop="emit('cancelSchedule')"
        >×</button>
      </Badge>

      <TodoBadge v-else-if="key === 'todos'" :todos="todos" :flashing="flashing" />

      <!-- Subagent badge — the subagents themselves are hidden from the list -->
      <Badge
        v-else-if="key === 'subagents'"
        size="count"
        class="session-loop-indicator"
        tone="accent"
        :title="`${pendingSubagents} subagent${pendingSubagents === 1 ? '' : 's'} working for this session`"
      >🔥{{ pendingSubagents }}</Badge>

      <!-- G8 loop badge — an in-progress auto-continue loop must never be invisible -->
      <Badge
        v-else-if="key === 'loop'"
        size="count"
        class="session-loop-indicator"
        tone="accent"
        title="Loop driving: consecutive Stop-hook auto-continues in flight. A user prompt or the kill switch ends it."
      >🔁{{ loopContinues }}</Badge>

      <!-- Artifact badge — click to show this session's artifact panel -->
      <button
        v-else-if="key === 'artifacts'"
        class="session-artifact-entry"
        type="button"
        :title="`Show ${artifactCount} artifact${artifactCount === 1 ? '' : 's'}`"
        @click.stop="emit('showArtifacts')"
      >
        <Badge size="count" class="session-artifact-count" tone="neutral">📄{{ artifactCount }}</Badge>
      </button>
    </template>
  </span>
</template>

<style scoped>
.session-chips {
  display: inline-flex;
  align-items: center;
  gap: var(--spacing-xs);
  flex: 0 0 auto;
  min-width: 0;
}

.session-notify-chip { cursor: pointer; }
.session-notify-chip:hover { border-color: var(--accent); }

.session-schedule-badge.badge--warn {
  display: inline-flex;
  align-items: center;
  gap: var(--spacing-xs);
  max-width: 120px;
  font-size: var(--font-size-xs);
}
.session-schedule-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.session-schedule-cancel {
  background: none;
  border: none;
  color: var(--text-secondary);
  cursor: pointer;
  padding: 0 2px;
  font-size: var(--font-size-sm);
  line-height: 1;
}
.session-schedule-cancel:hover { color: var(--danger); }

.session-loop-indicator.badge--accent { background: var(--bg-tertiary); }

.session-artifact-entry {
  display: inline-flex;
  align-items: center;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  flex-shrink: 0;
  cursor: pointer;
  font-family: inherit;
}
.session-artifact-count.badge--neutral {
  gap: 2px;
  background: var(--bg-tertiary);
  border: 1px solid var(--border);
  color: var(--text-secondary);
  font-weight: 400;
}
.session-artifact-entry:hover .session-artifact-count { border-color: var(--accent); color: var(--accent); }
</style>
