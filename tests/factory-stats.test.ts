import { describe, expect, it, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { PlanManager } from '../src/session/plan-manager.js';
import { PlanHistory } from '../src/session/plan-history.js';
import { buildFactoryStatsView, type FactoryRef } from '../src/session/factory-stats.js';
import type { PlanTransition } from '../src/types/plan.js';
import type { EtaRecord } from '../src/session/eta-tracker.js';

const MIN = 60_000;
// Weeks start on Tuesday (time-tracker periodEdges); 2026-10-20 is a Tuesday.
const TUE = new Date(2026, 9, 20, 9, 0).getTime();

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'helm-factory-stats-'));
  dirs.push(d);
  return d;
}

describe('PlanManager plan:state feed', () => {
  it('reports every status change with the plan, its sequence and holder, in order', () => {
    const dir = tempDir();
    const pm = new PlanManager(undefined, { plansDir: join(dir, 'plans') } as never);
    const seen: PlanTransition[] = [];
    pm.on('plan:state', (t: PlanTransition) => seen.push(t));

    const seq = pm.createSequence(dir, 'S');
    const plan = pm.create(dir, 'P', 'desc');
    pm.assignSequence(plan.id, seq.id);
    pm.claimPlan(plan.id, 'worker-1');
    pm.setState(plan.id, 'coding');
    pm.setState(plan.id, 'review');
    pm.setState(plan.id, 'coding');
    pm.setState(plan.id, 'review');
    pm.completeItem(plan.id, 'all done and tested');

    expect(seen.map(t => [t.from, t.to])).toEqual([
      [null, 'planning'], ['planning', 'ready'],
      ['ready', 'coding'], ['coding', 'review'], ['review', 'coding'], ['coding', 'review'], ['review', 'done'],
    ]);
    // Done keeps the holder (cleared after the event) and the sequence.
    expect(seen.at(-1)).toMatchObject({ planId: plan.id, sequenceId: seq.id, sessionId: 'worker-1' });
  });

  it('a no-op state set is not history', () => {
    const dir = tempDir();
    const pm = new PlanManager(undefined, { plansDir: join(dir, 'plans') } as never);
    const plan = pm.create(dir, 'P', 'desc');
    const seen: PlanTransition[] = [];
    pm.on('plan:state', (t: PlanTransition) => seen.push(t));
    pm.setState(plan.id, 'ready');
    expect(seen).toEqual([]);
  });
});

describe('PlanHistory', () => {
  it('round-trips transitions and skips a torn line', () => {
    const dir = tempDir();
    const history = new PlanHistory(dir);
    history.append({ planId: 'a', dirPath: 'X:/r', from: null, to: 'planning', at: 1 });
    appendFileSync(join(dir, 'plan-history.jsonl'), '{"planId":"b","to":\n', 'utf8');
    history.append({ planId: 'a', dirPath: 'X:/r', from: 'planning', to: 'ready', at: 2 });
    expect(history.loadAll().map(t => t.to)).toEqual(['planning', 'ready']);
  });

  it('an absent file is an empty history', () => {
    expect(new PlanHistory(join(tempDir(), 'none')).loadAll()).toEqual([]);
  });
});

function tr(planId: string, from: PlanTransition['from'], to: PlanTransition['to'], minute: number, over: Partial<PlanTransition> = {}): PlanTransition {
  return { planId, dirPath: 'X:/r', sequenceId: 'seq-a', from, to, at: TUE + minute * MIN, ...over };
}

const FACTORIES: FactoryRef[] = [
  { id: 'fa', name: 'alpha', sequenceIds: ['seq-a'] },
  { id: 'fb', name: 'beta', sequenceIds: ['seq-b'] },
];

describe('buildFactoryStatsView', () => {
  // p1: ready 0-10 (queued 10), coding 10-40, review 40-50, bounce, coding 50-60, review 60-70, done 70.
  // p2: ready 0-30, coding 30-50 (codex), review 50-55, done 55.
  // p3: other factory's sequence: never counted for alpha.
  const history: PlanTransition[] = [
    tr('p1', 'planning', 'ready', 0),
    tr('p1', 'ready', 'coding', 10, { cliType: 'claude' }),
    tr('p1', 'coding', 'review', 40),
    tr('p1', 'review', 'coding', 50),
    tr('p1', 'coding', 'review', 60),
    tr('p1', 'review', 'done', 70),
    tr('p2', 'planning', 'ready', 0),
    tr('p2', 'ready', 'coding', 30, { cliType: 'codex' }),
    tr('p2', 'coding', 'review', 50),
    tr('p2', 'review', 'done', 55),
    tr('p3', 'ready', 'coding', 0, { sequenceId: 'seq-b' }),
    tr('p3', 'coding', 'done', 5, { sequenceId: 'seq-b' }),
  ];
  const now = TUE + 24 * 60 * MIN;

  it('derives cycle, stage time, bounces and per-CLI rows for one factory', () => {
    const view = buildFactoryStatsView(history, [], FACTORIES, 'day', TUE, 'fa', id => id.toUpperCase(), now);
    expect(view.summary).toMatchObject({ done: 2, avgCycleMin: 43, medianCycleMin: 43, bouncesPerPlan: 0.5 });
    // queued (10+30)/2, coding (40+20)/2, review (20+5)/2
    expect(view.stages).toEqual({ labels: ['queued', 'coding', 'review', 'blocked'], minutes: [20, 30, 13, 0] });
    expect(view.byCli).toEqual([
      { cliType: 'claude', label: 'CLAUDE', done: 1, avgCycleMin: 60, medianCycleMin: 60, bounces: 1, firstPassPct: 0, etaOnTimePct: null },
      { cliType: 'codex', label: 'CODEX', done: 1, avgCycleMin: 25, medianCycleMin: 25, bounces: 0, firstPassPct: 100, etaOnTimePct: null },
    ]);
    expect(view.throughput.values.reduce((a, b) => a + b, 0)).toBe(2);
  });

  it('counts a plan\'s time from before it joined the sequence (regression)', () => {
    const late = [tr('p9', null, 'ready', 0, { sequenceId: undefined }), tr('p9', 'ready', 'coding', 20), tr('p9', 'coding', 'done', 30)];
    const view = buildFactoryStatsView(late, [], FACTORIES, 'day', TUE, 'fa', id => id, now);
    expect(view.stages.minutes[0]).toBe(20);
    expect(view.summary.stalledMin).toBe(20);
  });

  it('all factories together count every factory plan', () => {
    expect(buildFactoryStatsView(history, [], FACTORIES, 'day', TUE, null, id => id, now).summary.done).toBe(3);
  });

  it('stalled = some plan ready while none coding', () => {
    // 0-10 both ready, nobody coding → 10 min stalled; after that someone codes until 70.
    const view = buildFactoryStatsView(history, [], FACTORIES, 'day', TUE, 'fa', id => id, now);
    expect(view.summary.stalledMin).toBe(10);
  });

  it('scores only the scoped factory sessions\' ETAs', () => {
    const eta = (factoryId: string | undefined, actualMin: number): EtaRecord => ({
      startedAt: TUE, firstAt: TUE + 10 * MIN, finalAt: TUE + 10 * MIN, endedAt: TUE + actualMin * MIN,
      outcome: 'cleared', cliType: 'claude', dir: 'X:/r', sessionName: 's', ...(factoryId ? { factoryId } : {}),
    });
    const view = buildFactoryStatsView(history, [eta('fa', 8), eta('fa', 30), eta('fb', 5), eta(undefined, 5)], FACTORIES, 'day', TUE, 'fa', id => id, now);
    expect(view.summary).toMatchObject({ etaTotal: 2, etaOnTimePct: 50 });
    // Per CLI: only claude set ETAs; codex has none to score.
    expect(view.byCli.map(r => [r.cliType, r.etaOnTimePct])).toEqual([['claude', 50], ['codex', null]]);
  });

  it('an empty history is an empty view, not an error', () => {
    const view = buildFactoryStatsView([], [], FACTORIES, 'week', TUE, null, id => id, now);
    expect(view.summary).toMatchObject({ done: 0, avgCycleMin: null, bouncesPerPlan: null, etaOnTimePct: null, stalledMin: 0 });
    expect(view.factories).toEqual([{ id: 'fa', name: 'alpha' }, { id: 'fb', name: 'beta' }]);
  });
});
