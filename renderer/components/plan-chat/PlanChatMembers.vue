<script setup lang="ts">
/** Who is on the plan: activity, role and the note each one works on. A click picks that session's badge. */
import { factoryRole } from '../../factory/factory-roles.js';
import { MEMORY_KIND_LABELS } from '../../memories/memory-kinds.js';
import { planPersonStyle } from '../../plans/plan-person-colors.js';
import { spanText, timeLeftText } from '../../plans/plan-chat-text.js';
import { getActivityColor } from '../../state-colors.js';
import { useNow } from '../../composables/useNow.js';
import type { PlanChatMember } from '../../../src/types/plan-chat.js';

defineProps<{ members: PlanChatMember[]; selectedId: string | null; open: boolean }>();
const emit = defineEmits<{ pick: [sessionId: string] }>();
const now = useNow();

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
    <button
      v-for="member in members"
      :key="member.sessionId"
      type="button"
      class="plan-chat-member focusable"
      :class="{ 'plan-chat-member--selected': member.sessionId === selectedId }"
      :style="planPersonStyle(member)"
      :aria-pressed="member.sessionId === selectedId"
      :title="`Write to ${member.name}`"
      @click="emit('pick', member.sessionId)"
    >
      <span class="plan-chat-member__head">
        <i class="plan-chat-member__dot" :style="{ backgroundColor: getActivityColor(member.activity) }" :title="member.activity" />
        <strong class="plan-chat-member__name">{{ member.name }}</strong>
      </span>
      <span v-if="roleLine(member)" class="plan-chat-member__line">{{ roleLine(member) }}</span>
      <span class="plan-chat-member__line" :title="member.taken?.text">{{ member.taken ? `${MEMORY_KIND_LABELS[member.taken.kind].one}: ${member.taken.text}` : 'Nothing taken' }}</span>
      <span v-if="stateLine(member)" class="plan-chat-member__line">{{ stateLine(member) }}</span>
    </button>
  </div>
</template>

<style scoped>
.plan-chat-members { display: flex; min-height: 0; flex-direction: column; gap: 10px; overflow: auto; padding: 10px; }
.plan-chat-members__empty { margin: 0; color: var(--text-secondary); font-size: var(--font-size-sm); }
.plan-chat-member { display: flex; min-width: 0; flex: none; flex-direction: column; gap: 1px; padding: 9px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-secondary); color: var(--text-secondary); font: inherit; font-size: var(--font-size-sm); text-align: left; cursor: pointer; }
.plan-chat-member:hover { background: var(--bg-tertiary); }
.plan-chat-member:focus-visible { outline: none; box-shadow: var(--focus-ring); }
.plan-chat-member--selected { border-color: var(--person); }
.plan-chat-member__head { display: flex; min-width: 0; align-items: center; gap: 7px; }
.plan-chat-member__dot { width: 8px; height: 8px; flex: none; border-radius: 50%; }
.plan-chat-member__name { overflow: hidden; color: var(--person); font-size: var(--font-size-md); text-overflow: ellipsis; white-space: nowrap; }
.plan-chat-member__line { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
