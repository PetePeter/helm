/**
 * One chart for a session's usage: context, 5h and weekly quota, all as % USED
 * over the same recent span. Context % is measured against the ring's circle
 * (red sits at RING_RED_AT), so the amber/red guides land where the ring turns
 * and a session past the circle reads above 100. Mirrored in Android's UsageChart.kt.
 */
import type { ContextUsageSample } from '../types/session.js';
import { RING_RED_AT, type ContextLimits } from './context-limits.js';
import { QUOTA_HISTORY_SPAN_MS, type QuotaHistoryPoint } from './quota-burn.js';
import type { SessionQuotaUsageSnapshot } from './quota-usage.js';

export const USAGE_CHART_SPAN_MS = QUOTA_HISTORY_SPAN_MS;

/** x is 0..1 across the span (1 = now); pct is percent used. */
export interface UsageChartPoint { x: number; pct: number }

export interface UsageChart {
  /** The top edge in percent: 100, or higher when context overflows the circle. */
  ceiling: number;
  /** Context amber/red guides in percent; absent without limits. */
  amberPct?: number;
  redPct?: number;
  context: UsageChartPoint[];
  fiveHour: UsageChartPoint[];
  weekly: UsageChartPoint[];
}

/** Tokens as % of the ring's circle; undefined without limits. */
export function contextPercent(tokens: number, limits: ContextLimits | undefined): number | undefined {
  if (!limits || limits.red <= 0) return undefined;
  return (tokens / (limits.red / RING_RED_AT)) * 100;
}

type QuotaReading = Pick<SessionQuotaUsageSnapshot, 'fiveHour' | 'weekly' | 'measuredAtEpochMs'> & { history?: QuotaHistoryPoint[] };

export function usageChart(
  samples: readonly ContextUsageSample[] | undefined,
  limits: ContextLimits | undefined,
  quota: QuotaReading | null | undefined,
  now: number,
): UsageChart | null {
  const start = now - USAGE_CHART_SPAN_MS;
  const x = (at: number) => Math.min(1, Math.max(0, (at - start) / USAGE_CHART_SPAN_MS));
  const inSpan = (at: number) => at >= start && at <= now;

  const context = limits
    ? (samples ?? []).filter((s) => inSpan(s.at)).map((s) => ({ x: x(s.at), pct: contextPercent(s.tokens, limits)! }))
    : [];
  // The reading's own point is dropped for a window that has since reset: its
  // percent is unknown now, and drawing it would contradict the "unknown" shown
  // beside the chart. Earlier history stays; it was true when it was measured.
  const history = (quota?.history ?? []).filter((p) => inSpan(p.at));
  const reading = quota && inSpan(quota.measuredAtEpochMs) ? quota : undefined;
  const fiveHour = [
    ...history.flatMap((p) => (p.fiveHour === undefined ? [] : [{ x: x(p.at), pct: p.fiveHour }])),
    ...(reading?.fiveHour && now <= reading.fiveHour.resetsAtEpochMs ? [{ x: x(reading.measuredAtEpochMs), pct: reading.fiveHour.usedPercent }] : []),
  ];
  const weekly = [
    ...history.map((p) => ({ x: x(p.at), pct: p.weekly })),
    ...(reading && now <= reading.weekly.resetsAtEpochMs ? [{ x: x(reading.measuredAtEpochMs), pct: reading.weekly.usedPercent }] : []),
  ];
  if (!context.length && !fiveHour.length && !weekly.length) return null;

  const peak = Math.max(100, ...context.map((p) => p.pct));
  return {
    ceiling: peak > 100 ? peak * 1.05 : 100,
    amberPct: limits ? contextPercent(limits.amber, limits) : undefined,
    redPct: limits ? RING_RED_AT * 100 : undefined,
    context,
    fiveHour,
    weekly,
  };
}
