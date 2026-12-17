<script setup lang="ts">
/**
 * The session activity dot with its context fill around it. The dot says what the
 * session is doing (centralised colours, invariant 8); the ring says how full its
 * context is. Hovering shows the graph. Without a reading or limits it is the
 * plain dot in the same footprint, so rows never shift when the first reading lands.
 */
import { computed, ref } from 'vue';
import type { ContextUsageSample, SessionContextUsageSnapshot, SessionQuotaUsageSnapshot } from '../../../src/types/session.js';
import { contextRing, resolveContextLimits } from '../../../src/session/context-limits.js';
import { describeQuotaUsage, quotaUsageLevel, type QuotaUsageReading } from '../../../src/session/quota-usage.js';
import { getActivityColor } from '../../state-colors.js';
import { resolveCliTypeRecord } from '../../utils.js';
import { memberContextLimits } from '../../factory/member-context-limits.js';
import { formatQuotaAsOf, formatQuotaBurn, formatQuotaResetIn, sessionContextUsageTitle } from '../../session-context-usage.js';
import { useNow } from '../../composables/useNow.js';
import { quotaBurn } from '../../../src/session/quota-burn.js';
import { contextPercent, usageChart, type UsageChartPoint } from '../../../src/session/usage-chart.js';

function sameQuotaReading(a: QuotaUsageReading, b: QuotaUsageReading): boolean {
  return a.fresh === b.fresh
    && a.measuredAt === b.measuredAt
    && a.fiveHour?.usedPercent === b.fiveHour?.usedPercent
    && a.fiveHour?.resetsAtEpochMs === b.fiveHour?.resetsAtEpochMs
    && a.weekly.usedPercent === b.weekly.usedPercent
    && a.weekly.resetsAtEpochMs === b.weekly.resetsAtEpochMs;
}

const props = withDefaults(defineProps<{
  activityLevel: string;
  cliType?: string;
  contextUsage?: SessionContextUsageSnapshot;
  quotaUsage?: SessionQuotaUsageSnapshot | null;
  contextHistory?: ContextUsageSample[];
  /** A factory member's id: the user's per-factory limits for its role win over the CLI type's. */
  sessionId?: string;
  /** Outer diameter in px. */
  size?: number;
}>(), { size: 16 });

const limits = computed(() => resolveContextLimits(
  props.cliType ? resolveCliTypeRecord(props.cliType) : null,
  props.contextUsage?.window,
  memberContextLimits(props.sessionId, props.cliType),
));
const ring = computed(() => (props.contextUsage ? contextRing(props.contextUsage.tokens, limits.value) : undefined));
// Whole-pixel radii keep the stroke edges crisp; a fractional edge anti-aliases the gap away.
const thickness = computed(() => Math.max(2, Math.round(props.size * 0.18)));
const quotaGap = computed(() => Math.max(2, Math.round(props.size * 0.12)));
// The row holds the account's last known reading however old; age and resets
// are read off the clock here, so a quiet account is marked stale, never hidden.
const now = useNow();
const quota = computed(() => props.quotaUsage ?? null);
// Rebuilt from the clock every tick, but handed on unchanged unless something a
// row shows has moved: a fresh object each tick would re-render every session's ring.
const reading = computed<QuotaUsageReading | null>((previous) => {
  if (!quota.value) return null;
  const next = describeQuotaUsage(quota.value, now.value);
  return previous && sameQuotaReading(previous, next) ? previous : next;
});
const quotaStale = computed(() => reading.value !== null && !reading.value.fresh);
const quotaAsOf = computed(() => (quotaStale.value && reading.value ? formatQuotaAsOf(reading.value.measuredAt, now.value) : undefined));
const quotaArcs = computed(() => {
  const r = reading.value;
  if (!r) return [];
  // A weekly-only plan draws no 5h arc.
  return ([['fiveHour', 'left'], ['weekly', 'right']] as const).flatMap(([key, side]) => {
    const window = r[key];
    return window ? [{ key, side, used: window.usedPercent }] : [];
  });
});
const indicatorSize = computed(() => props.size + (quota.value ? 2 * (quotaGap.value + thickness.value) : 0));
const ringRadius = computed(() => (props.size - thickness.value) / 2);
const quotaRadius = computed(() => (indicatorSize.value - thickness.value) / 2);
/** Half-circle arc around the indicator's centre; `from` is the start side, sweeping clockwise. */
function quotaArc(from: 'left' | 'right'): string {
  const c = indicatorSize.value / 2;
  const r = quotaRadius.value;
  const [x0, x1] = from === 'left' ? [c - r, c + r] : [c + r, c - r];
  return `M${x0} ${c} A${r} ${r} 0 0 1 ${x1} ${c}`;
}
const style = computed(() => ({
  '--ring-size': `${props.size}px`,
  '--indicator-size': `${indicatorSize.value}px`,
  '--ring-thickness': `${thickness.value}px`,
  '--dot-size': `${Math.max(4, Math.round(props.size * 0.38))}px`,
}));

// Fixed-position so the sidebar's scroll container cannot clip the card.
const cardAt = ref<{ top: number; left: number } | null>(null);
// One row per chart line, all % USED; amber/red still win over the line hue.
const usageRows = computed(() => {
  const rows: { key: string; label: string; usedPercent: number | null; level: string; resetIn?: string; burn?: string; burnHot?: boolean }[] = [];
  const last = props.contextHistory?.at(-1) ?? (props.contextUsage ? { tokens: props.contextUsage.tokens } : undefined);
  const ctxPct = last ? contextPercent(last.tokens, limits.value) : undefined;
  if (ctxPct !== undefined) rows.push({ key: 'context', label: 'Context', usedPercent: Math.round(ctxPct), level: ring.value?.level ?? 'ok' });
  const q = quota.value;
  const r = reading.value;
  if (q && r) {
    for (const [key, label] of [['fiveHour', '5h'], ['weekly', 'Week']] as const) {
      const window = r[key];
      const held = q[key];
      if (!window || !held) continue;
      const used = window.usedPercent;
      if (used === null) {
        // The window ended after this reading, so its percent is no longer true.
        rows.push({ key, label, usedPercent: null, level: 'unknown', resetIn: 'window reset, awaiting a new reading' });
        continue;
      }
      // A burn rate extrapolates to now, which is meaningless from an old reading.
      const burn = r.fresh ? quotaBurn(q.history ?? [], q, key, now.value) : null;
      rows.push({
        key,
        label,
        usedPercent: Math.round(used),
        level: quotaUsageLevel(used),
        resetIn: formatQuotaResetIn(held.resetsAtEpochMs, now.value),
        burn: formatQuotaBurn(burn),
        burnHot: burn?.beforeReset ?? false,
      });
    }
  }
  return rows;
});
const CHART = { width: 280, height: 90 };
const chart = computed(() => {
  const c = usageChart(props.contextHistory, limits.value, quota.value, now.value);
  if (!c) return null;
  const y = (pct: number) => CHART.height * (1 - Math.min(pct, c.ceiling) / c.ceiling);
  const line = (points: UsageChartPoint[]) => points.map((p) => `${(p.x * CHART.width).toFixed(1)},${y(p.pct).toFixed(1)}`).join(' ');
  return {
    context: line(c.context),
    fiveHour: line(c.fiveHour),
    weekly: line(c.weekly),
    guides: [['warn', c.amberPct], ['hot', c.redPct], ['full', c.ceiling > 100 ? 100 : undefined]]
      .filter((g): g is [string, number] => g[1] !== undefined)
      .map(([level, pct]) => ({ level, y: y(pct) })),
  };
});
function showCard(event: MouseEvent): void {
  if (!chart.value && !usageRows.value.length) return;
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  cardAt.value = { top: rect.bottom + 6, left: Math.max(rect.left - 8, 4) };
}
</script>

<template>
  <span
    class="context-ring"
    :class="{ 'has-quota': quota, 'is-stale': quotaStale }"
    :style="style"
    @mouseenter="showCard"
    @mouseleave="cardAt = null"
  >
    <svg v-if="quota" class="quota-ring" :viewBox="`0 0 ${indicatorSize} ${indicatorSize}`" aria-hidden="true">
      <template v-for="arc in quotaArcs" :key="arc.key">
        <path
          class="quota-ring__track"
          :class="{ 'quota-ring__track--unknown': arc.used === null }"
          pathLength="100"
          :d="quotaArc(arc.side)"
        />
        <path
          v-if="arc.used !== null"
          class="quota-ring__arc"
          :class="`level-${quotaUsageLevel(arc.used)}`"
          pathLength="100"
          :style="{ strokeDasharray: `${100 - arc.used} 100` }"
          :d="quotaArc(arc.side)"
        />
      </template>
    </svg>
    <span
      class="context-ring__inner"
      :class="[ring && `level-${ring.level}`, { 'has-ring': ring, overflow: ring?.overflow }]"
    >
      <svg v-if="ring" class="context-ring__arc" :viewBox="`0 0 ${size} ${size}`" aria-hidden="true">
        <circle class="context-ring__track" :cx="size / 2" :cy="size / 2" :r="ringRadius" />
        <circle
          class="context-ring__fill"
          :cx="size / 2"
          :cy="size / 2"
          :r="ringRadius"
          pathLength="100"
          :style="{ strokeDasharray: `${ring.fill * 100} 100` }"
        />
      </svg>
      <span class="context-ring__dot" :style="{ background: getActivityColor(activityLevel) }" />
    </span>
    <Teleport to="body">
      <div v-if="cardAt" class="context-card" :style="{ top: `${cardAt.top}px`, left: `${cardAt.left}px` }">
        <div class="context-card__head">{{ sessionContextUsageTitle(contextUsage) }}</div>
        <svg
          v-if="chart"
          class="usage-chart"
          :viewBox="`0 0 ${CHART.width} ${CHART.height}`"
          :width="CHART.width"
          :height="CHART.height"
          aria-label="Usage over the last 5 hours"
        >
          <line class="usage-chart__guide" x1="0" :x2="CHART.width" y1="0" y2="0" />
          <line class="usage-chart__guide" x1="0" :x2="CHART.width" :y1="CHART.height" :y2="CHART.height" />
          <line v-for="g in chart.guides" :key="g.level" class="usage-chart__limit" :class="`level-${g.level}`" x1="0" :x2="CHART.width" :y1="g.y" :y2="g.y" />
          <polyline class="usage-chart__line usage-chart__line--weekly" :points="chart.weekly" />
          <polyline class="usage-chart__line usage-chart__line--fiveHour" :points="chart.fiveHour" />
          <polyline class="usage-chart__line usage-chart__line--context" :points="chart.context" />
        </svg>
        <div v-for="row in usageRows" :key="row.key" class="usage-row" :class="[`usage-row--${row.key}`, `level-${row.level}`]">
          <span class="usage-row__label">{{ row.label }}</span>
          <span class="usage-row__bar"><span class="usage-row__fill" :style="{ width: `${Math.min(row.usedPercent ?? 0, 100)}%` }" /></span>
          <span class="usage-row__pct">{{ row.usedPercent === null ? 'unknown' : `${row.usedPercent}%` }}</span>
          <span v-if="row.resetIn || row.burn" class="usage-row__reset">
            {{ row.resetIn }}<template v-if="row.resetIn && row.burn"> · </template>
            <span v-if="row.burn" :class="{ 'usage-row__burn--hot': row.burnHot }">{{ row.burn }}</span>
          </span>
        </div>
        <div v-if="quotaAsOf" class="usage-asof">Quota as of {{ quotaAsOf }}</div>
      </div>
    </Teleport>
  </span>
</template>

<style scoped>
.context-ring {
  position: relative;
  display: inline-grid;
  place-items: center;
  flex: 0 0 auto;
  width: var(--indicator-size);
  height: var(--indicator-size);
}
.context-ring__inner {
  --ring-color: var(--accent);
  position: relative;
  display: inline-grid;
  place-items: center;
  flex: 0 0 auto;
  width: var(--ring-size);
  height: var(--ring-size);
}
.context-ring__inner.level-warn { --ring-color: var(--status-blocked); }
.context-ring__inner.level-hot { --ring-color: var(--danger); }
.quota-ring {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: visible;
  pointer-events: none;
}
.quota-ring__track,
.quota-ring__arc {
  fill: none;
  stroke-width: var(--ring-thickness);
  stroke-linecap: butt;
}
.quota-ring__track { stroke: var(--border); }
/* Unknown, not empty: an empty arc would read as fully used. */
.quota-ring__track--unknown { stroke-dasharray: 3 4; }
/* An old reading is still the best value known; dim it rather than drop it. */
.context-ring.is-stale .quota-ring { opacity: 0.5; }
.quota-ring__arc { --quota-color: var(--accent); stroke: var(--quota-color); }
.quota-ring__arc.level-warn { --quota-color: var(--status-blocked); }
.quota-ring__arc.level-hot { --quota-color: var(--danger); }
.context-ring__arc {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  /* Start the fill at twelve o'clock, like the phone. */
  transform: rotate(-90deg);
}
.context-ring__track,
.context-ring__fill {
  fill: none;
  stroke-width: var(--ring-thickness);
}
.context-ring__track { stroke: var(--border); }
.context-ring__fill { stroke: var(--ring-color); }
.context-ring__dot {
  width: var(--dot-size);
  height: var(--dot-size);
  border-radius: 50%;
}
/* Past the circle: the ring heartbeats; reduce-motion keeps a static halo instead. */
.context-ring__inner.overflow { animation: context-heartbeat 1.1s infinite; border-radius: 50%; }
@keyframes context-heartbeat {
  0%, 60%, 100% { transform: scale(1); box-shadow: 0 0 0 0 transparent; }
  10% { transform: scale(1.2); box-shadow: 0 0 6px 1px var(--danger); }
  22% { transform: scale(1); }
  34% { transform: scale(1.14); box-shadow: 0 0 4px 1px var(--danger); }
}
@media (prefers-reduced-motion: reduce) {
  .context-ring__inner.overflow { animation: none; box-shadow: 0 0 5px 1px var(--danger); }
}
.context-card {
  position: fixed;
  z-index: 1000;
  padding: var(--spacing-sm);
  background: var(--bg-tertiary);
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.6);
  pointer-events: none;
}
.context-card__head {
  margin-bottom: var(--spacing-xs);
  color: var(--text-secondary);
  font-size: var(--font-size-xs);
}
.usage-row {
  --line-color: var(--accent);
  --row-color: var(--line-color);
  display: grid;
  grid-template-columns: 52px 1fr 34px;
  gap: 2px var(--spacing-xs);
  align-items: center;
  margin-top: var(--spacing-xs);
  font-size: var(--font-size-xs);
}
.usage-row--fiveHour { --line-color: var(--quota-5h); }
.usage-row--weekly { --line-color: var(--quota-week); }
/* The bar warns amber/red; the label keeps its line's hue so the rows stay the legend. */
.usage-row.level-warn { --row-color: var(--status-blocked); }
.usage-row.level-hot { --row-color: var(--danger); }
.usage-row__label { color: var(--line-color); font-weight: 600; }
.usage-row__pct { text-align: right; font-variant-numeric: tabular-nums; }
.usage-row__bar { height: 6px; border-radius: 3px; background: var(--border); overflow: hidden; }
.usage-row__fill { display: block; height: 100%; border-radius: 3px; background: var(--row-color); }
.usage-row__reset { grid-column: 2 / 4; color: var(--text-secondary); }
.usage-row__burn--hot { color: var(--danger); }
.usage-asof { margin-top: var(--spacing-xs); color: var(--text-secondary); font-size: var(--font-size-xs); }
.usage-chart { display: block; overflow: visible; background: var(--bg-secondary); border-radius: 4px; }
.usage-chart__guide { stroke: var(--border); vector-effect: non-scaling-stroke; }
/* Dashes mark limits; hue tells the lines apart. */
.usage-chart__limit { stroke-dasharray: 4 3; stroke-opacity: 0.7; vector-effect: non-scaling-stroke; }
.usage-chart__limit.level-warn { stroke: var(--status-blocked); }
.usage-chart__limit.level-hot { stroke: var(--danger); }
.usage-chart__limit.level-full { stroke: var(--text-dim); }
.usage-chart__line { fill: none; stroke-width: 2; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
.usage-chart__line--context { stroke: var(--accent); }
.usage-chart__line--fiveHour { stroke: var(--quota-5h); }
.usage-chart__line--weekly { stroke: var(--quota-week); }
</style>
