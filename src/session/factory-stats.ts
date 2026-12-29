/**
 * The Statistics pane's Factory tab (desktop and phone): how plans flow through
 * factories, derived from plan-history.jsonl and the scored ETAs. A plan belongs
 * to a factory when the sequence it was in at the change is one of the factory's.
 */

import { columnLabel } from './chart-model.js';
import { periodEdges, type TimesheetPeriod } from './time-tracker.js';
import { summarizeEstimates, type EtaRecord } from './eta-tracker.js';
import type { PlanStatus, PlanTransition } from '../types/plan.js';

/** The states a plan waits or works in on its way to done, in pipeline order. */
export const FACTORY_STAGES = ['ready', 'coding', 'review', 'blocked'] as const;
type Stage = typeof FACTORY_STAGES[number];

export interface FactoryRef { id: string; name: string; sequenceIds: string[] }

/** Where the Factory tab reads from: the plan history and the profile's factories. */
export interface FactoryStatsSource {
  history(): PlanTransition[];
  factories(): FactoryRef[];
}

export function factoryStatsSource(
  history: { loadAll(): PlanTransition[] },
  factories: { list(): Array<{ id: string; name: string; sequenceIds?: string[] }> },
): FactoryStatsSource {
  return {
    history: () => history.loadAll(),
    factories: () => factories.list().map(f => ({ id: f.id, name: f.name, sequenceIds: f.sequenceIds ?? [] })),
  };
}

export interface FactoryStatsSummary {
  done: number;
  /** First coding → done, over done plans that were ever coded. */
  avgCycleMin: number | null;
  medianCycleMin: number | null;
  /** Explicit failures per scored plan. */
  bouncesPerPlan: number | null;
  /** Factory sessions' ETAs started in the period. */
  etaTotal: number;
  etaOnTimePct: number | null;
  /** Time in the period a plan was ready and none was coding: the factory stood still with work waiting. */
  stalledMin: number;
}

export interface FactoryStatsView {
  factories: Array<{ id: string; name: string }>;
  summary: FactoryStatsSummary;
  /** Average minutes a done plan spent in each stage. */
  stages: { labels: string[]; minutes: number[] };
  /** Plans done per period column. */
  throughput: { labels: string[]; values: number[] };
  /** Done plans by the CLI that last held them. */
  byCli: Array<{
    cliType: string; label: string; done: number; avgCycleMin: number | null; medianCycleMin: number | null; bounces: number;
    /** Percentage passing their first recorded verdict. */
    firstPassPct: number | null;
    /** This CLI's factory ETAs started in the period; null when it set none. */
    etaOnTimePct: number | null;
  }>;
}

const minutes = (ms: number): number => Math.round(ms / 60_000);
const avg = (xs: number[]): number | null => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
const isStage = (s: PlanStatus | null): s is Stage => (FACTORY_STAGES as readonly string[]).includes(s ?? '');

interface PlanRun {
  transitions: PlanTransition[];
  done: PlanTransition;
  cycleMs: number | null;
  stageMs: Record<Stage, number>;
  bounces: number;
  firstVerdict?: 'pass' | 'fail';
  cliType?: string;
}

/** One done plan's walk through its states, up to the completion counted. */
function runOf(transitions: PlanTransition[], done: PlanTransition): PlanRun {
  const upTo = transitions.filter(t => t.at <= done.at);
  const stageMs: Record<Stage, number> = { ready: 0, coding: 0, review: 0, blocked: 0 };
  let bounces = 0;
  let firstCoding: number | null = null;
  let cliType: string | undefined;
  for (let i = 0; i < upTo.length; i++) {
    const t = upTo[i];
    if (t.cliType) cliType = t.cliType;
    if (t.to === 'coding' && firstCoding === null) firstCoding = t.at;
    if (t.reviewVerdict === 'fail') bounces++;
    const next = upTo[i + 1];
    if (next && isStage(t.to)) stageMs[t.to] += next.at - t.at;
  }
  return { transitions: upTo, firstVerdict: upTo.find(t => t.reviewVerdict)?.reviewVerdict, done, cycleMs: firstCoding === null ? null : done.at - firstCoding, stageMs, bounces, cliType };
}

/** Minutes in [from, to) when some plan was ready and none was coding. */
function stalledMinutes(byPlan: Map<string, PlanTransition[]>, from: number, to: number): number {
  const cuts = new Set<number>([from, to]);
  for (const list of byPlan.values()) for (const t of list) if (t.at > from && t.at < to) cuts.add(t.at);
  const points = [...cuts].sort((a, b) => a - b);
  const stateAt = (list: PlanTransition[], at: number): PlanStatus | null => {
    let s: PlanStatus | null = null;
    for (const t of list) { if (t.at <= at) s = t.to; else break; }
    return s;
  };
  let stalled = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const at = points[i];
    let ready = false;
    let coding = false;
    for (const list of byPlan.values()) {
      const s = stateAt(list, at);
      if (s === 'ready') ready = true;
      else if (s === 'coding') coding = true;
    }
    if (ready && !coding) stalled += points[i + 1] - at;
  }
  return minutes(stalled);
}

export function buildFactoryStatsView(
  history: PlanTransition[],
  etas: EtaRecord[],
  factories: FactoryRef[],
  period: TimesheetPeriod,
  anchor: number,
  factoryId: string | null,
  labelOf: (cliType: string) => string,
  now: number,
): FactoryStatsView {
  const edges = periodEdges(period, anchor);
  const start = edges[0];
  const end = edges[edges.length - 1];
  const scope = factoryId ? factories.filter(f => f.id === factoryId) : factories;
  const sequences = new Set(scope.flatMap(f => f.sequenceIds));
  const scopeIds = new Set(scope.map(f => f.id));

  // A plan is in scope, whole history included, if it ever changed state inside one of the
  // scope's sequences: plans are usually created first and handed to a sequence after.
  const inScope = new Set(history.filter(t => t.sequenceId && sequences.has(t.sequenceId)).map(t => t.planId));
  const byPlan = new Map<string, PlanTransition[]>();
  for (const t of [...history].sort((a, b) => a.at - b.at)) {
    if (!inScope.has(t.planId)) continue;
    const list = byPlan.get(t.planId) ?? [];
    list.push(t);
    byPlan.set(t.planId, list);
  }

  const runs: PlanRun[] = [];
  for (const list of byPlan.values()) {
    for (const t of list) {
      if (t.to === 'done' && t.at >= start && t.at < end) runs.push(runOf(list, t));
    }
  }

  const scored = runs.filter(r => r.firstVerdict);
  const cycles = runs.flatMap(r => r.cycleMs === null ? [] : [r.cycleMs]);
  const factoryEtas = etas.filter(r => r.startedAt >= start && r.startedAt < end
    && r.factoryId !== undefined && (factoryId ? r.factoryId === factoryId : scopeIds.has(r.factoryId)));
  const etaSummary = summarizeEstimates(factoryEtas);

  const columns = edges.slice(0, -1);
  const cliTypes = [...new Set(runs.map(r => r.cliType ?? 'unknown'))].sort();

  return {
    factories: factories.map(f => ({ id: f.id, name: f.name })),
    summary: {
      done: runs.length,
      avgCycleMin: cycles.length ? minutes(avg(cycles)!) : null,
      medianCycleMin: cycles.length ? minutes(median(cycles)!) : null,
      bouncesPerPlan: scored.length ? Math.round((scored.reduce((n, r) => n + r.bounces, 0) / scored.length) * 10) / 10 : null,
      etaTotal: etaSummary.total,
      etaOnTimePct: etaSummary.total ? etaSummary.onTimePct : null,
      stalledMin: stalledMinutes(byPlan, start, Math.min(end, now)),
    },
    stages: {
      labels: ['queued', 'coding', 'review', 'blocked'],
      minutes: FACTORY_STAGES.map(s => runs.length ? minutes(avg(runs.map(r => r.stageMs[s]))!) : 0),
    },
    throughput: {
      labels: columns.map(c => columnLabel(period, c)),
      values: columns.map((c, i) => runs.filter(r => r.done.at >= c && r.done.at < edges[i + 1]).length),
    },
    byCli: cliTypes.map(cliType => {
      const mine = runs.filter(r => (r.cliType ?? 'unknown') === cliType);
      const reviewed = mine.filter(r => r.firstVerdict);
      const c = mine.flatMap(r => r.cycleMs === null ? [] : [r.cycleMs]);
      const eta = summarizeEstimates(factoryEtas.filter(r => r.cliType === cliType));
      return {
        cliType,
        label: cliType === 'unknown' ? 'unknown' : labelOf(cliType),
        done: mine.length,
        avgCycleMin: c.length ? minutes(avg(c)!) : null,
        medianCycleMin: c.length ? minutes(median(c)!) : null,
        bounces: mine.reduce((n, r) => n + r.bounces, 0),
        firstPassPct: reviewed.length ? Math.round(100 * reviewed.filter(r => r.firstVerdict === 'pass').length / reviewed.length) : null,
        etaOnTimePct: eta.total ? eta.onTimePct : null,
      };
    }),
  };
}
