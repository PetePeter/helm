<script setup lang="ts">
/**
 * "<lead> +2" for a plan several sessions work on (card, chip, session row).
 * Renders nothing for one session or none, so those places look unchanged.
 */
import { computed } from 'vue';
import { state } from '../../state.js';
import { planMembers, type PlanClaims } from '../../plans/plan-team.js';

const props = defineProps<{ plan: PlanClaims }>();
const members = computed(() => planMembers(props.plan, state.sessions));
</script>

<template>
  <span v-if="members.length > 1" class="plan-team" :title="`On this plan: ${members.map(m => m.name).join(', ')}`">
    <span class="plan-team__lead">{{ members[0]!.name }}</span>{{ ' ' }}<span class="plan-team__more">+{{ members.length - 1 }}</span>
  </span>
</template>

<style scoped>
/* The name gives way, never the count. */
.plan-team { display: inline-flex; flex: 0 1 auto; gap: 4px; min-width: 0; color: var(--text-secondary); font-size: 11px; white-space: nowrap; }
.plan-team__lead { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.plan-team__more { flex: none; }
</style>
