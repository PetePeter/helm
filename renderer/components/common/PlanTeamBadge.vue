<script setup lang="ts">
/**
 * "<lead> +2" for a plan several sessions work on (card, chip, session row), or
 * "Huddle, 3 workers" when they are a factory's workers on it together.
 * Renders nothing for one session or none, so those places look unchanged.
 */
import { computed } from 'vue';
import { state } from '../../state.js';
import { huddleReason, huddleSize, planMembers, type PlanClaims } from '../../plans/plan-team.js';

const props = defineProps<{ plan: PlanClaims }>();
const members = computed(() => planMembers(props.plan, state.sessions));
const workers = computed(() => huddleSize(props.plan, state.sessions));
const tooltip = computed(() => {
  const names = members.value.map((member, index) => workers.value && index === 0 ? `${member.name} (lead)` : member.name);
  const reason = workers.value ? huddleReason(props.plan, state.sessions) : null;
  return [`On this plan: ${names.join(', ')}`, ...(reason ? [reason] : [])].join('\n');
});
</script>

<template>
  <span v-if="members.length > 1" class="plan-team" :title="tooltip">
    <span v-if="workers" class="plan-team__lead">Huddle, {{ workers }} workers</span>
    <template v-else><span class="plan-team__lead">{{ members[0]!.name }}</span>{{ ' ' }}<span class="plan-team__more">+{{ members.length - 1 }}</span></template>
  </span>
</template>

<style scoped>
/* The name gives way, never the count. */
.plan-team { display: inline-flex; flex: 0 1 auto; gap: 4px; min-width: 0; color: var(--text-secondary); font-size: 11px; white-space: nowrap; }
.plan-team__lead { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.plan-team__more { flex: none; }
</style>
