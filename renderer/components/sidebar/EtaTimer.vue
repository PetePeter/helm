<script setup lang="ts">
/**
 * EtaTimer.vue — a row's ETA (`🏁 14:30`, or `🏁 late 5m` once past).
 *
 * Reads the once-a-second tick itself, so a tick re-renders this span and not
 * the card around it (see ElapsedClock.vue). The root carries the card's
 * `.session-timer` styling through the parent's scope id.
 */
import { computed } from 'vue';
import { state } from '../../state.js';
import { formatSessionEta } from '../../session-eta.js';
import type { SessionEta } from '../../../src/types/session.js';

const props = defineProps<{ eta: SessionEta }>();

const display = computed(() => {
  state.lastOutputTimes.get('__tick__');
  return formatSessionEta(props.eta);
});
</script>

<template>
  <span
    class="session-timer session-eta-timer"
    :class="{ 'session-eta-timer--late': display.isLate }"
    :title="display.title"
  >{{ display.text }}</span>
</template>
