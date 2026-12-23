<script setup lang="ts">
/**
 * StatusStrip.vue — Gamepad connection indicator, session counts, PC stats.
 *
 * Shows a green/grey dot for gamepad connected/disconnected, the count of
 * connected gamepads, the session counts, and on the right CPU, RAM and disks.
 */
import { computed } from 'vue';
import PcStatsMeters from './PcStatsMeters.vue';

const props = defineProps<{
  gamepadCount: number;
  totalSessions: number;
  activeSessions: number;
}>();

const dotColor = computed(() => props.gamepadCount > 0 ? '#44cc44' : '#555555');
const dotTitle = computed(() =>
  props.gamepadCount > 0
    ? `${props.gamepadCount} gamepad${props.gamepadCount > 1 ? 's' : ''} connected`
    : 'No gamepad connected'
);
</script>

<template>
  <div class="status-strip">
    <span class="gamepad-status">
      <span class="gamepad-dot" :style="{ background: dotColor }" :title="dotTitle" />
      <span class="gamepad-count">🎮 {{ gamepadCount }}</span>
    </span>

    <span class="status-counts">
      {{ totalSessions }} session{{ totalSessions !== 1 ? 's' : '' }}
      <template v-if="activeSessions > 0">
        · {{ activeSessions }} active
      </template>
    </span>

    <PcStatsMeters />
  </div>
</template>

<style scoped>
/* The PC stats give way in a narrow window, never this side. */
.gamepad-status,
.status-counts { flex-shrink: 0; white-space: nowrap; }
</style>
