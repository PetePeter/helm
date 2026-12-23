<script setup lang="ts">
/**
 * PcStatsMeters.vue — CPU and RAM with a 2 hour graph, then each local disk.
 * Reads the stats itself, so a sample every 5 s rerenders only the meters.
 *
 * An item over the limit beats like the context circle of a full session.
 */
import { computed } from 'vue';
import { usePcStats } from '../../composables/usePcStats';

const stats = usePcStats();

interface Item {
  label: string;
  percent: number;
  alert: boolean;
  history?: Array<number | null>;
}

const items = computed<Item[]>(() => {
  if (!stats.value) return [];
  const { cpu, ram, disks } = stats.value;
  return [
    ...(cpu ? [{ label: 'CPU', ...cpu }] : []),
    ...(ram ? [{ label: 'RAM', ...ram }] : []),
    ...disks.map(disk => ({ label: disk.name, percent: disk.percent, alert: disk.alert })),
  ];
});

/** Alerts start at different moments; one shared start time makes them beat together. */
function beatInStep(event: AnimationEvent): void {
  for (const beat of (event.currentTarget as HTMLElement).getAnimations({ subtree: true })) beat.startTime = 0;
}

function ariaLabel(item: Item): string {
  return `${item.label} ${item.percent} percent${item.alert ? ', over 90' : ''}`;
}
</script>

<template>
  <div v-if="stats" class="pc-stats" role="group" aria-label="PC stats" @animationstart="beatInStep">
    <span
      v-for="item in items"
      :key="item.label"
      class="pc-stat"
      :class="{
        'pc-stat--graph': item.history,
        'pc-stat--alert': item.alert,
      }"
      role="img"
      :aria-label="ariaLabel(item)"
    >
      <span class="pc-stat__label">{{ item.label }}</span>
      <span v-if="item.history" class="pc-stat__graph">
        <span
          v-for="(value, slot) in item.history"
          :key="slot"
          class="pc-stat__notch"
          :class="{ 'pc-stat__notch--empty': value === null }"
          :style="value === null ? undefined : { height: `${value}%` }"
        />
      </span>
      <span class="pc-stat__value">{{ item.percent }}%</span>
    </span>
  </div>
</template>

<style scoped>
/* PC stats (docs/pc-stats.md). In a narrow window the graphs give way first, then the items wrap. */
.pc-stats {
  display: flex;
  flex: 1 1 0;
  flex-wrap: wrap;
  justify-content: flex-end;
  /* Room for two alerts next to or above each other to beat (2px a side each). */
  gap: var(--spacing-xs);
  min-width: 0;
}
.pc-stat {
  display: flex;
  align-items: center;
  gap: var(--spacing-xs);
  padding: 0 6px;
  /* Room for the alert's frame, always there, so an alert moves nothing. */
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.pc-stat__value { color: var(--text-primary); }
.pc-stat--graph {
  --graph-width: 71px; /* 24 notches of 2px, 1px apart */
  flex: 1 1 auto;
  gap: 5px;
  /* Label + value + graph + 2 gaps, paddings and borders: grow up to the full graph, no further. */
  max-width: calc(2.2em + 2.5em + var(--graph-width) + 24px);
}
.pc-stat--graph .pc-stat__label { flex: 0 0 2.2em; }
.pc-stat--graph .pc-stat__value { flex: 0 0 2.5em; text-align: right; }
.pc-stat__graph {
  display: flex;
  flex: 1 1 0;
  align-items: flex-end;
  /* Too narrow: the oldest notches drop off on the left. */
  justify-content: flex-end;
  gap: 1px;
  min-width: 0;
  height: 15px;
  overflow: hidden;
  position: relative;
  padding-bottom: 1px;
  /* Also keeps the notches out of the item's own width, so they never force a wrap. */
  container-type: inline-size;
}
.pc-stat__graph::after {
  content: '';
  position: absolute;
  inset: auto 0 0;
  height: 1px;
  background: var(--text-dim);
}
/* No room for 5 notches: no graph, rather than a stray line. */
@container (max-width: 13px) {
  .pc-stat__graph::after,
  .pc-stat__notch { display: none; }
}
.pc-stat__notch {
  flex: 0 0 2px;
  min-height: 1px;
  background: var(--text-secondary);
}
.pc-stat__notch--empty { visibility: hidden; }
.pc-stat--alert { position: relative; isolation: isolate; }
/*
 * The frame beats, not the item: it grows by the same 2px a side however wide the item is,
 * and the text stays sharp. No reduced-motion exception: the user wants this alert seen.
 */
.pc-stat--alert::before {
  content: '';
  position: absolute;
  z-index: -1;
  inset: calc(-1px - 2px * var(--beat));
  border: 1px solid var(--danger);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--danger) 20%, transparent);
  animation: heartbeat 1.1s infinite;
}
.pc-stat--alert .pc-stat__label,
.pc-stat--alert .pc-stat__value { color: var(--danger); }
</style>
