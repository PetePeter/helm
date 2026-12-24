<script setup lang="ts">
/** "Asked for by <name>: <why>" for a plan whose huddle a worker asked for. Renders nothing for one its manager started. */
import { computed } from 'vue';
import { state } from '../../state.js';
import { huddleReason, type PlanClaims } from '../../plans/plan-team.js';

const props = defineProps<{ plan: PlanClaims }>();
const reason = computed(() => huddleReason(props.plan, state.sessions));
</script>

<template>
  <span v-if="reason" class="huddle-reason" :title="reason">{{ reason }}</span>
</template>

<style scoped>
.huddle-reason { min-width: 0; overflow: hidden; color: var(--text-secondary); font-size: var(--font-size-sm); text-overflow: ellipsis; white-space: nowrap; }
</style>
