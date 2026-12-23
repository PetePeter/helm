import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EtaPersistence } from '../src/session/eta-persistence.js';
import { EtaTracker, computeEtaRange, summarizeEstimates, type EtaRecord, type EtaWhere } from '../src/session/eta-tracker.js';

const MIN = 60_000;
const T0 = new Date(2026, 9, 20, 10, 0).getTime();
const here: EtaWhere = { cliType: 'claude-code', dir: 'X:/repo', sessionName: 'worker' };

function record(predictedMin: number, actualMin: number, over: Partial<EtaRecord> = {}): EtaRecord {
  return {
    startedAt: T0, firstAt: T0 + predictedMin * MIN, finalAt: T0 + predictedMin * MIN,
    endedAt: T0 + actualMin * MIN, outcome: 'cleared', ...here, ...over,
  };
}

describe('EtaTracker', () => {
  let dir: string;
  let now: number;
  let tracker: EtaTracker;
  const make = () => new EtaTracker({ persistence: new EtaPersistence(dir), now: () => now });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eta-tracker-'));
    now = T0;
    tracker = make();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('a re-set keeps the first start and first guess but moves the shown ETA', () => {
    const first = tracker.set(undefined, { minutes: 10 }, here);
    now = T0 + 9 * MIN;
    const second = tracker.set(first, { minutes: 1 }, here);
    expect(second).toMatchObject({ startedAt: T0, firstAt: T0 + 10 * MIN, at: T0 + 10 * MIN, setAt: now });
    now = T0 + 30 * MIN;
    expect(tracker.close(second, here, 'cleared')).toMatchObject({ startedAt: T0, firstAt: T0 + 10 * MIN, finalAt: T0 + 10 * MIN });
  });

  it('stays open past ETA + 10m; unmarked only after 3x the guess (min 1h), capped there', () => {
    const eta = tracker.set(undefined, { minutes: 30 }, here);
    now = T0 + 60 * MIN;
    expect(tracker.closeIfOverdue(eta, here)).toBeNull();
    now = T0 + 91 * MIN;
    expect(tracker.closeIfOverdue(eta, here)).toMatchObject({ outcome: 'unmarked', endedAt: T0 + 90 * MIN });
  });

  it('re-setting the ETA later never pushes the unmarked cap past 3x the first guess', () => {
    let eta = tracker.set(undefined, { minutes: 30 }, here);
    now = T0 + 80 * MIN;
    eta = tracker.set(eta, { minutes: 60 }, here);
    now = T0 + 91 * MIN;
    expect(tracker.closeIfOverdue(eta, here)).toMatchObject({ outcome: 'unmarked', endedAt: T0 + 90 * MIN });
  });

  it('a re-set past the cap closes the old estimate as unmarked and starts fresh', () => {
    const old = tracker.set(undefined, { minutes: 15 }, here);
    now = T0 + 70 * MIN;
    const fresh = tracker.set(old, { minutes: 10 }, here);
    expect(tracker.query(0, Infinity)).toEqual([expect.objectContaining({ outcome: 'unmarked', endedAt: T0 + 60 * MIN })]);
    expect(fresh).toMatchObject({ startedAt: now, firstAt: now + 10 * MIN });
  });

  it('a late clear counts as cleared with its real end, and is learnable', () => {
    const eta = tracker.set(undefined, { minutes: 15 }, here);
    now = T0 + 55 * MIN;
    const rec = tracker.close(eta, here, 'cleared');
    expect(rec).toMatchObject({ outcome: 'cleared', endedAt: T0 + 55 * MIN });
    const history = Array.from({ length: 5 }, () => rec);
    expect(computeEtaRange(history, here, T0, T0 + 10 * MIN)?.samples).toBe(5);
  });

  it('a rescope closes the old estimate unpunished and starts a fresh clock and first guess', () => {
    const old = tracker.set(undefined, { minutes: 10 }, here);
    now = T0 + 30 * MIN;
    const fresh = tracker.set(old, { minutes: 20, rescope: 'user added the export step' }, here);
    expect(fresh).toMatchObject({ startedAt: now, firstAt: now + 20 * MIN });
    expect(tracker.query(0, Infinity)).toEqual([expect.objectContaining({
      outcome: 'rescoped', endedAt: T0 + 30 * MIN, reason: 'user added the export step',
    })]);
  });
});

describe('computeEtaRange', () => {
  const at = T0 + 20 * MIN;

  it('ignores unmarked records, first guesses under 5m, and other CLI or folder', () => {
    const noise = [
      record(10, 30, { outcome: 'unmarked' }),
      record(10, 30, { outcome: 'rescoped' }),
      record(4, 40),
      record(10, 30, { cliType: 'codex' }),
      record(10, 30, { dir: 'X:/other' }),
    ];
    const good = [1, 2, 3, 4, 5].map(() => record(10, 10));
    expect(computeEtaRange([...noise, ...good], here, T0, at)).toEqual({ lo: at, hi: at, samples: 5 });
  });
});

describe('summarizeEstimates', () => {
  it('counts on-time against the first guess, median slip, and unmarked', () => {
    const s = summarizeEstimates([
      record(10, 8),
      record(10, 14),
      record(10, 20, { outcome: 'unmarked' }),
    ]);
    expect(s).toEqual({ total: 3, onTimePct: 33, medianSlipMin: 4, unmarked: 1, rescoped: 0 });
  });
});
