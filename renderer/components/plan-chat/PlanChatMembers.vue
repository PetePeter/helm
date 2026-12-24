<script setup lang="ts">
/**
 * Who is on the plan: activity, role and the note each one works on. A click picks that session's badge, and
 * shows what else can be done with it. In the main window each one also shows what its own card would: a
 * huddle's workers have no card, so this is where the user sees which of them needs something.
 */
import { computed, ref } from 'vue';
import AppButton from '../common/AppButton.vue';
import NotificationCarousel from '../sidebar/NotificationCarousel.vue';
import SessionRowChips from '../sidebar/SessionRowChips.vue';
import { chipsPresent, workerSignals, type WorkerSignals } from '../../plans/worker-signals.js';
import { planRowChips } from '../../session-row.js';
import { state } from '../../state.js';
import { factoryRole } from '../../factory/factory-roles.js';
import { MEMORY_KIND_LABELS } from '../../memories/memory-kinds.js';
import { planPersonStyle } from '../../plans/plan-person-colors.js';
import { spanText, timeLeftText } from '../../plans/plan-chat-text.js';
import { getActivityColor } from '../../state-colors.js';
import { useNow } from '../../composables/useNow.js';
import type { PlanChatMember } from '../../../src/types/plan-chat.js';

export type MemberAction = 'terminal' | 'chat' | 'artifacts' | 'cancelSchedule' | 'close';

/** `local`: this window holds the sessions, so it can open and close them. */
const props = defineProps<{ members: PlanChatMember[]; selectedId: string | null; open: boolean; local: boolean }>();
const emit = defineEmits<{
  pick: [sessionId: string];
  act: [action: MemberAction, sessionId: string];
  menu: [sessionId: string, position: { x: number; y: number }];
  dismiss: [notificationId: string];
  dismissAll: [sessionId: string];
}>();
const now = useNow();
const notesOpenFor = ref<string | null>(null);

const signals = computed(() => new Map(!props.local ? [] : state.sessions
  .filter((session) => props.members.some((member) => member.sessionId === session.id))
  .map((session): [string, WorkerSignals] => [session.id, workerSignals(session)])));
const signalsOf = (member: PlanChatMember) => signals.value.get(member.sessionId);
/** The other alerts are in the member's own state line already. */
const isWaiting = (member: PlanChatMember) => signalsOf(member)?.alerts.find((alert) => alert.includes('Waiting'));

function openMenu(event: MouseEvent, sessionId: string): void {
  const at = (event.currentTarget as HTMLElement).getBoundingClientRect();
  emit('menu', sessionId, { x: at.left, y: at.bottom });
}

function roleLine(member: PlanChatMember): string {
  return [member.lead ? 'Lead' : '', member.roleId ? factoryRole(member.roleId).label : ''].filter(Boolean).join(' · ');
}

function stateLine(member: PlanChatMember): string {
  if (member.frozen) return 'Frozen';
  if (member.outOfQuota) return 'Out of quota';
  if (member.taken) return timeLeftText(member.taken, now.value);
  if (member.activity === 'active' || !member.lastActiveAt) return '';
  return `Idle ${spanText(now.value - member.lastActiveAt)}`;
}
</script>

<template>
  <div class="plan-chat-members">
    <p v-if="!members.length" class="plan-chat-members__empty">Nobody is on this plan.<template v-if="open"> What you write is kept for the next session that joins.</template></p>
    <div
      v-for="member in members"
      :key="member.sessionId"
      class="plan-chat-member-box"
      :class="{ 'plan-chat-member-box--selected': member.sessionId === selectedId, 'plan-chat-member-box--flash': !!signalsOf(member)?.flash }"
      :style="planPersonStyle(member)"
    >
      <button
        type="button"
        class="plan-chat-member focusable"
        :aria-pressed="member.sessionId === selectedId"
        :title="`Write to ${member.name}`"
        @click="emit('pick', member.sessionId)"
      >
        <span class="plan-chat-member__head">
          <i class="plan-chat-member__dot" :style="{ backgroundColor: getActivityColor(member.activity) }" :title="member.activity" />
          <strong class="plan-chat-member__name">{{ member.name }}</strong>
        </span>
        <span v-if="roleLine(member)" class="plan-chat-member__line">{{ roleLine(member) }}</span>
        <span v-if="isWaiting(member)" class="plan-chat-member__line plan-chat-member__line--alert">{{ isWaiting(member) }}</span>
        <span class="plan-chat-member__line" :title="member.taken?.text">{{ member.taken ? `${MEMORY_KIND_LABELS[member.taken.kind].one}: ${member.taken.text}` : 'Nothing taken' }}</span>
        <span v-if="stateLine(member)" class="plan-chat-member__line">{{ stateLine(member) }}</span>
      </button>
      <template v-if="signalsOf(member)">
        <SessionRowChips
          class="plan-chat-member__chips"
          :keys="planRowChips(chipsPresent([signalsOf(member)!]), 6).shown"
          :notification-count="signalsOf(member)!.notifications.length"
          :notifications-open="notesOpenFor === member.sessionId"
          :unread-chat-count="signalsOf(member)!.unread"
          :scheduled-at="signalsOf(member)!.scheduledAt"
          :todos="signalsOf(member)!.todos"
          :pending-subagents="signalsOf(member)!.subagents"
          :artifact-count="signalsOf(member)!.artifacts"
          :flashing="false"
          @toggle-notifications="notesOpenFor = notesOpenFor === member.sessionId ? null : member.sessionId"
          @show-artifacts="emit('act', 'artifacts', member.sessionId)"
          @cancel-schedule="emit('act', 'cancelSchedule', member.sessionId)"
        />
        <NotificationCarousel
          v-if="notesOpenFor === member.sessionId && signalsOf(member)!.notifications.length"
          :notifications="signalsOf(member)!.notifications"
          :session-id="member.sessionId"
          @dismiss="emit('dismiss', $event)"
          @dismiss-all="emit('dismissAll', member.sessionId)"
        />
        <div v-if="member.sessionId === selectedId" class="plan-chat-member__actions">
          <AppButton variant="secondary" size="sm" class="focusable" @click="emit('act', 'terminal', member.sessionId)">Terminal</AppButton>
          <AppButton variant="secondary" size="sm" class="focusable" @click="emit('act', 'chat', member.sessionId)">Own chat</AppButton>
          <AppButton variant="secondary" size="sm" class="focusable" aria-haspopup="menu" @click="openMenu($event, member.sessionId)">Actions</AppButton>
          <AppButton variant="secondary" size="sm" class="focusable" @click="emit('act', 'close', member.sessionId)">Close</AppButton>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.plan-chat-members { display: flex; min-height: 0; flex-direction: column; gap: 10px; overflow: auto; padding: 10px; }
.plan-chat-members__empty { margin: 0; color: var(--text-secondary); font-size: var(--font-size-sm); }
.plan-chat-member-box { display: flex; min-width: 0; flex: none; flex-direction: column; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-secondary); }
.plan-chat-member-box:hover { background: var(--bg-tertiary); }
.plan-chat-member-box--selected { border-color: var(--person); }
.plan-chat-member-box--flash { border-color: var(--accent); background: var(--accent-tint); }
.plan-chat-member { display: flex; min-width: 0; flex-direction: column; gap: 1px; padding: 9px 10px; border: 0; border-radius: 8px; background: none; color: var(--text-secondary); font: inherit; font-size: var(--font-size-sm); text-align: left; cursor: pointer; }
.plan-chat-member:focus-visible { outline: none; box-shadow: var(--focus-ring); }
.plan-chat-member__chips { flex-wrap: wrap; padding: 0 10px 8px; }
.plan-chat-member__actions { display: flex; flex-wrap: wrap; gap: 6px; padding: 0 10px 9px; }
.plan-chat-member__line--alert { color: var(--text-primary); }
.plan-chat-member__head { display: flex; min-width: 0; align-items: center; gap: 7px; }
.plan-chat-member__dot { width: 8px; height: 8px; flex: none; border-radius: 50%; }
.plan-chat-member__name { overflow: hidden; color: var(--person); font-size: var(--font-size-md); text-overflow: ellipsis; white-space: nowrap; }
.plan-chat-member__line { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
