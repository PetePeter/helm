/** TimeTracker: 5-minute slots credited to the project the user worked in. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TimeTracker, SUBMIT_WEIGHT, buildKeySheet, buildTimesheet, summarizeProjects, periodEdges, type SessionWhere } from '../src/session/time-tracker.js';
import { TimePersistence } from '../src/session/time-persistence.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const MIN = 60_000;
const SUBMIT = SUBMIT_WEIGHT;
/** A Tuesday, local midnight, so day bucketing is stable in any time zone. */
const DAY0 = new Date(2026, 8, 29).getTime();
const at = (h: number, m: number, s = 0) => DAY0 + h * 60 * MIN + m * MIN + s * 1000;

const SESSIONS: Record<string, SessionWhere> = {
  a1: { projectKey: 'pA', projectName: 'Alpha', dir: 'C:/alpha', cliType: 'claude-code' },
  a2: { projectKey: 'pA', projectName: 'Alpha', dir: 'C:/alpha/sub', cliType: 'codex' },
  a3: { projectKey: 'pA', projectName: 'Alpha', dir: 'C:/alpha/worktree', cliType: 'claude-code' },
  b1: { projectKey: 'pB', projectName: 'Beta', dir: 'C:/beta' },
};

let dir: string;
let clock: number;

function tracker() {
  return new TimeTracker({
    persistence: new TimePersistence(dir),
    resolve: id => SESSIONS[id] ?? null,
    now: () => clock,
  });
}

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'time-tracker-')); clock = at(9, 0); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function userSlots(t: TimeTracker, from = DAY0, to = DAY0 + 24 * 60 * MIN) {
  return t.query(from, to).filter(s => s.kind === 'user');
}

describe('TimeTracker', () => {
  it('persists keypress counts by project and day across sessions and restarts', () => {
    const first = tracker();
    first.recordKeys('a1', 2, at(9, 0));
    first.recordKeys('a2', 3, at(9, 1));
    first.recordKeys('b1', 4, at(9, 2));
    first.flush();

    const second = tracker();
    clock = at(9, 3);
    second.recordKeys('a1', 5, at(9, 3));
    clock = DAY0 + 24 * 60 * MIN;
    second.recordKeys('a1', 1, DAY0 + 24 * 60 * MIN);
    const slots = second.query(DAY0, DAY0 + 2 * 24 * 60 * MIN);
    const sheet = buildKeySheet(slots, periodEdges('day', DAY0));
    expect(sheet.rows.map(row => [row.projectKey, row.keys.slice(0, 2)])).toEqual([
      ['pA', [10, 1]],
      ['pB', [4, 0]],
    ]);
    expect(sheet.totals.slice(0, 2)).toEqual([14, 1]);
    expect(buildTimesheet(slots, null, periodEdges('day', DAY0)).rows).toEqual([]);
    expect(summarizeProjects(slots)).toEqual([]);
  });

  it('does not let a future keypress timestamp close the current user-time slot', () => {
    const t = tracker();
    t.recordUser(10, 'a1');
    t.recordKeys('a1', 1, at(9, 10));
    t.recordUser(10, 'a1');
    expect(userSlots(t)).toHaveLength(1);
    expect(t.query(DAY0, DAY0 + 24 * 60 * MIN).find(slot => slot.kind === 'keys')?.start).toBe(at(9, 0));
  });

  it('ignores a slot with only a few stray keystrokes, counts one with enough', () => {
    const t = tracker();
    for (let i = 0; i < SUBMIT - 1; i++) t.recordUser(1, 'a1');
    clock = at(9, 5);
    for (let i = 0; i < SUBMIT; i++) t.recordUser(1, 'a1');
    expect(userSlots(t).map(s => s.start)).toEqual([at(9, 5)]);
  });

  it('gives a contested slot to the project with the most input, ties to the latest', () => {
    const t = tracker();
    clock = at(9, 0); t.recordUser(SUBMIT, 'a1'); t.recordUser(SUBMIT, 'a1');
    clock = at(9, 1); t.recordUser(SUBMIT, 'b1');
    clock = at(9, 5); t.recordUser(SUBMIT, 'a1');
    clock = at(9, 6); t.recordUser(SUBMIT, 'b1');
    expect(userSlots(t).map(s => s.projectKey)).toEqual(['pA', 'pB']);
  });

  it('arms AI time for a user-originated prompt, but not a system prompt', () => {
    const t = tracker();
    t.recordPrompt('a1', 'system');
    expect(t.query(DAY0, DAY0 + 24 * 60 * MIN)).toEqual([]);
    t.recordPrompt('a1', 'user');
    expect(t.query(DAY0, DAY0 + 24 * 60 * MIN).map(s => s.kind).sort()).toEqual(['ai', 'user']);
  });

  it('persists closed slots and reloads them in a fresh tracker', () => {
    const t = tracker();
    t.recordUser(SUBMIT, 'a1');
    clock = at(9, 7); t.recordUser(SUBMIT, 'b1');
    t.flush();
    expect(userSlots(tracker()).map(s => s.projectKey)).toEqual(['pA', 'pB']);
  });

  it('skips a corrupt line instead of failing the month', () => {
    const t = tracker();
    t.recordUser(SUBMIT, 'a1');
    t.flush();
    const file = fs.readdirSync(dir).find(f => f.endsWith('.jsonl'))!;
    fs.appendFileSync(path.join(dir, file), '{not json\n');
    expect(userSlots(tracker())).toHaveLength(1);
  });

  it('writes each slot into the file of the month it started in', () => {
    const t = tracker();
    clock = new Date(2026, 9, 31, 23, 58).getTime(); t.recordUser(SUBMIT, 'a1');
    clock = new Date(2026, 10, 1, 0, 1).getTime(); t.recordUser(SUBMIT, 'a1');
    t.flush();
    expect(fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort()).toEqual(['2026-10.jsonl', '2026-11.jsonl']);
  });
});

describe('buildTimesheet', () => {

  it('cuts day, week and month views on local calendar edges', () => {
    const hour = periodEdges('hour', at(15, 20));
    expect(hour).toEqual(Array.from({ length: 25 }, (_, i) => at(i, 0)));
    const day = periodEdges('day', at(15, 0));
    expect(day).toHaveLength(8);
    expect(new Date(day[0]).getDay()).toBe(2); // weeks start Tuesday
    expect(day[0]).toBeLessThanOrEqual(at(15, 0));
    const week = periodEdges('week', at(15, 0));
    expect(new Date(week[0]).getDay()).toBe(2);
    expect(week[0]).toBeLessThanOrEqual(new Date(2026, 8, 1).getTime());
    expect(week[week.length - 1]).toBeGreaterThanOrEqual(new Date(2026, 9, 1).getTime());
    const month = periodEdges('month', at(15, 0));
    expect(month).toEqual(Array.from({ length: 13 }, (_, i) => new Date(2026, i, 1).getTime()));
  });
});

describe('TimeTracker tokens', () => {
  const tokens = (t: TimeTracker) => t.query(DAY0, DAY0 + 24 * 60 * MIN).filter(s => s.kind === 'tokens');
  const total = (t: TimeTracker) => tokens(t).reduce((n, s) => n + (s.tokens ?? 0), 0);

  it('primes a new source instead of comparing it with a different source baseline', () => {
    clock = new Date(2026, 8, 25, 9, 0).getTime(); // Friday before the Tuesday week boundary.
    const first = tracker();
    first.recordTokens('a1', 4_000_000, 'statusline');
    first.recordTokens('a1', 4_020_000, 'statusline');
    first.flush();

    clock = at(9, 0);
    const resumed = tracker();
    resumed.recordTokens('a1', 150_000, 'transcript');
    resumed.recordTokens('a1', 170_000, 'transcript');
    resumed.recordTokens('a1', 4_050_000, 'statusline');
    resumed.recordTokens('a1', 4_070_000, 'statusline');

    // Friday's activity stays in the prior week; Tuesday only counts growth after each source is primed.
    expect(total(resumed)).toBe(40_000);
  });

  it("counts a sub-agent's first reading in full, then its rises, apart from the main context", () => {
    const t = tracker();
    t.recordTokens('a1', 10_000);
    t.recordSubagentTokens('a1', 'agent-x', 30_000);
    t.recordSubagentTokens('a1', 'agent-x', 30_000); // re-read: nothing new
    t.recordSubagentTokens('a1', 'agent-x', 45_000);
    t.recordSubagentTokens('a1', 'agent-y', 5_000);
    t.recordTokens('a1', 12_000);
    expect(total(t)).toBe(45_000 + 5_000 + 2_000);
  });

  it('adds the post-drop context when it falls (compact, /clear)', () => {
    const t = tracker();
    t.recordTokens('a1', 0);
    t.recordTokens('a1', 199_000);
    t.recordTokens('a1', 50_000);
    expect(total(t)).toBe(249_000);
  });

  it('keeps counting from the saved baselines after a restart, main context and sub-agents alike', () => {
    const first = tracker();
    expect(first.hasSavedBaselines).toBe(false);
    first.recordTokens('a1', 0); first.recordTokens('a1', 4_000);
    first.recordSubagentTokens('a1', 'agent-x', 30_000);
    first.flush();

    const second = tracker();
    expect(second.hasSavedBaselines).toBe(true);
    second.recordTokens('a1', 5_000); // grew 1k while Helm was down
    second.recordSubagentTokens('a1', 'agent-x', 34_000); // only the 4k since
    second.recordSubagentTokens('a1', 'agent-y', 2_000); // started while Helm was down: all new
    expect(total(second)).toBe(4_000 + 30_000 + 1_000 + 4_000 + 2_000);
  });

  it('does not lose growth from a reading it could not place yet', () => {
    const live: Record<string, SessionWhere> = {};
    const t = new TimeTracker({ persistence: new TimePersistence(dir), resolve: id => live[id] ?? null, now: () => clock });
    live.a1 = SESSIONS.a1;
    t.recordTokens('a1', 1_000);
    delete live.a1;
    t.recordTokens('a1', 6_000); // unplaceable: must not become the new baseline
    live.a1 = SESSIONS.a1;
    t.recordTokens('a1', 7_000);
    expect(total(t)).toBe(6_000);
  });
});
