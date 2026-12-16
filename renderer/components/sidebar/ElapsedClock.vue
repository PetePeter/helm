<script setup lang="ts">
/**
 * ElapsedClock.vue — a ticking stopwatch (formatClock) since a timestamp.
 *
 * The once-a-second tick is read HERE and nowhere above it. A row used to take
 * its time as text from the list, so the list re-rendered every second and
 * handed every card a new prop. Now the card passes the (stable) timestamp and
 * only this one span re-renders per tick.
 */
import { computed } from 'vue';
import { state } from '../../state.js';
import { formatClock } from '../../../src/utils/time-parser.js';

const props = defineProps<{ since: number }>();

const text = computed(() => {
  // The sentinel useTimerRefresh bumps each second; reading it is the subscription.
  state.lastOutputTimes.get('__tick__');
  return formatClock(Date.now() - props.since);
});
</script>

<template>
  <span>{{ text }}</span>
</template>
