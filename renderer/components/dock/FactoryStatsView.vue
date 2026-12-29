<script setup lang="ts">
/**
 * FactoryStatsView — the Statistics pane's Factory tab: how plans flow through
 * the factories (src/session/factory-stats.ts), from plan-history.jsonl.
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { BarController, BarElement, CategoryScale, Chart, LinearScale, Tooltip, type ChartConfiguration } from 'chart.js';
import zoomPlugin from 'chartjs-plugin-zoom';
import type { FactoryStatsView } from '../../../src/session/factory-stats.js';
import type { TimesheetPeriod } from '../../../src/session/time-tracker.js';
import { timeClient } from '../../ipc/clients.js';
import { readStatsChartTheme } from '../charts/stats-chart-config.js';
import { buildBarConfig, type EstimateChartTheme } from '../charts/estimate-chart-config.js';
import EmptyState from '../common/EmptyState.vue';

Chart.register(BarController, BarElement, CategoryScale, LinearScale, Tooltip, zoomPlugin);

const props = defineProps<{ period: TimesheetPeriod; anchor: number }>();
const REFRESH_MS = 60_000;

const view = ref<FactoryStatsView | null>(null);
const factoryId = ref('');
const host = ref<HTMLElement | null>(null);
const throughputCanvas = ref<HTMLCanvasElement | null>(null);
const stageCanvas = ref<HTMLCanvasElement | null>(null);
const charts: Chart[] = [];

let generation = 0;
async function refresh(): Promise<void> {
  const ticket = ++generation;
  const next = await timeClient.timeFactory(props.period, props.anchor, factoryId.value || null);
  if (ticket === generation && JSON.stringify(next) !== JSON.stringify(view.value)) view.value = next;
}

function readTheme(el: HTMLElement): EstimateChartTheme {
  const base = readStatsChartTheme(el);
  const styles = getComputedStyle(el);
  return {
    ...base,
    accent: styles.getPropertyValue('--accent').trim() || base.text,
    warning: styles.getPropertyValue('--warning').trim() || '#b58900',
  };
}

function render(): void {
  charts.splice(0).forEach(chart => chart.destroy());
  const v = view.value;
  if (!v?.summary.done || !host.value) return;
  const theme = readTheme(host.value);
  const targets: [HTMLCanvasElement | null, ChartConfiguration][] = [
    [throughputCanvas.value, buildBarConfig(v.throughput.labels, v.throughput.values, 'plans done', theme)],
    [stageCanvas.value, buildBarConfig(v.stages.labels, v.stages.minutes, 'minutes', theme, 'avg minutes per plan')],
  ];
  for (const [canvas, config] of targets) {
    if (!canvas) continue;
    const chart = new Chart(canvas, config);
    canvas.ondblclick = () => chart.resetZoom();
    charts.push(chart);
  }
}

const mins = (m: number | null): string => (m === null ? '—' : m >= 120 ? `${Math.round(m / 6) / 10}h` : `${m}m`);

watch(() => [props.period, props.anchor, factoryId.value], () => { void refresh(); }, { immediate: true });
watch(view, render, { flush: 'post' });
let timer: ReturnType<typeof setInterval> | undefined;
onMounted(() => { timer = setInterval(() => { void refresh(); }, REFRESH_MS); });
onBeforeUnmount(() => {
  clearInterval(timer);
  charts.forEach(chart => chart.destroy());
});
</script>

<template>
  <div ref="host" class="timesheet-scroll factory-stats">
    <EmptyState v-if="!view" title="Loading factory stats" loading />
    <template v-else>
      <label v-if="view.factories.length > 1 || factoryId" class="estimates-filter">
        Factory
        <select v-model="factoryId">
          <option value="">All factories</option>
          <option v-for="f in view.factories" :key="f.id" :value="f.id">{{ f.name }}</option>
        </select>
      </label>
      <div class="estimates-tiles">
        <div class="estimates-tile">Plans done<b class="estimates-good">{{ view.summary.done }}</b></div>
        <div class="estimates-tile">Avg cycle<b>{{ mins(view.summary.avgCycleMin) }}</b></div>
        <div class="estimates-tile">Median cycle<b>{{ mins(view.summary.medianCycleMin) }}</b></div>
        <div class="estimates-tile">Failures / reviewed plan<b>{{ view.summary.bouncesPerPlan ?? '—' }}</b></div>
        <div class="estimates-tile">ETA on time<b>{{ view.summary.etaOnTimePct === null ? '—' : `${view.summary.etaOnTimePct}%` }}</b><small>{{ view.summary.etaTotal }} estimates</small></div>
        <div class="estimates-tile" title="A plan was ready and nobody was coding">Stalled<b :class="{ 'estimates-late': view.summary.stalledMin > 0 }">{{ mins(view.summary.stalledMin) }}</b></div>
      </div>
      <EmptyState v-if="!view.summary.done" title="No factory plans finished in this period" />
      <template v-else>
        <div class="estimates-grid">
          <figure>
            <figcaption>Plans done</figcaption>
            <div class="estimates-chart"><canvas ref="throughputCanvas" aria-label="Plans done per period" /></div>
          </figure>
          <figure>
            <figcaption>Time per stage</figcaption>
            <div class="estimates-chart"><canvas ref="stageCanvas" aria-label="Average minutes per stage" /></div>
          </figure>
        </div>
        <table class="factory-table">
          <thead><tr><th>CLI</th><th>Done</th><th>Avg cycle</th><th>Median cycle</th><th>Failed reviews</th><th>First pass</th><th>ETA on time</th></tr></thead>
          <tbody>
            <tr v-for="row in view.byCli" :key="row.cliType">
              <td>{{ row.label }}</td><td>{{ row.done }}</td><td>{{ mins(row.avgCycleMin) }}</td><td>{{ mins(row.medianCycleMin) }}</td><td>{{ row.bounces }}</td><td>{{ row.firstPassPct === null ? '\u2014' : `${row.firstPassPct}%` }}</td><td>{{ row.etaOnTimePct === null ? '—' : `${row.etaOnTimePct}%` }}</td>
            </tr>
          </tbody>
        </table>
      </template>
    </template>
  </div>
</template>

<style scoped>
.timesheet-scroll { flex: 1; min-height: 0; overflow: auto; padding: var(--spacing-sm) var(--spacing-md); }
.estimates-filter { display: inline-flex; gap: var(--spacing-sm); align-items: center; margin-bottom: var(--spacing-sm); font-size: var(--font-size-sm); color: var(--text-secondary); }
.estimates-filter select { background: var(--bg-tertiary); color: var(--text-primary); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 2px var(--spacing-xs); font: inherit; }
.estimates-tiles { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--spacing-sm); max-width: 720px; margin-bottom: var(--spacing-md); }
.estimates-tile { background: var(--bg-tertiary); border-radius: var(--radius-sm); padding: var(--spacing-sm); color: var(--text-secondary); font-size: var(--font-size-sm); }
.estimates-tile b { display: block; margin-top: var(--spacing-xs); color: var(--text-primary); font-size: var(--font-size-lg); }
.estimates-tile small { display: block; color: var(--text-secondary); font-size: var(--font-size-sm); }
.estimates-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--spacing-md); margin-bottom: var(--spacing-md); }
.estimates-grid figure { margin: 0; min-width: 0; }
.estimates-grid figcaption { color: var(--text-secondary); font-size: var(--font-size-sm); margin-bottom: var(--spacing-xs); }
.estimates-chart { position: relative; height: 240px; touch-action: none; }
.factory-stats .estimates-good { color: var(--accent); }
.factory-stats .estimates-late { color: var(--warning, #b58900); }
.factory-table { border-collapse: collapse; font-size: var(--font-size-sm); }
.factory-table th, .factory-table td { padding: var(--spacing-xs) var(--spacing-sm); border-bottom: 1px solid var(--border); text-align: right; white-space: nowrap; }
.factory-table th:first-child, .factory-table td:first-child { text-align: left; }
.factory-table th { color: var(--text-secondary); font-weight: normal; }
</style>
