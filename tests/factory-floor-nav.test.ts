import { describe, expect, it } from 'vitest';
import { buildFactoryBoard, memberRow } from '../renderer/factory/factory-board.js';
import { floorFocusId as id, floorRows, nextFloorStop, type FloorLayoutInput, type FloorRow } from '../renderer/factory/factory-floor-nav.js';
import type { PlanItem, PlanSequence } from '../src/types/plan.js';
import { factory, member } from './factory-test-data.js';

function plan(planId: string, extra: Partial<PlanItem> = {}): PlanItem {
  return { id: planId, dirPath: 'X:/repo', title: `t-${planId}`, description: '', status: 'planning', createdAt: 1, updatedAt: 1, ...extra };
}
const sequence = (seqId: string, order: number): PlanSequence =>
  ({ id: seqId, dirPath: 'X:/repo', title: `seq-${seqId}`, missionStatement: '', sharedMemory: '', order, createdAt: 1, updatedAt: 1 });
const worker = (planId: string) => member(`w-${planId}`, 'worker', [], { planId });
const reviewer = (planId: string) => member(`r-${planId}`, 'reviewer', [], { planId });

/**
 * Lane sm1 (s1): In progress a, b; Review empty; Ready d.
 * Lane sm2 (s2): no plans, so no dirPath and no Queued/Done stops.
 * Lane sm3 (s3): Review c only.
 */
function floor(extra: Partial<FloorLayoutInput> = {}): FloorRow[] {
  const fm = member('fm', 'factory-manager', [
    member('sm1', 'sequence-manager', [worker('a'), worker('b'), worker('d')]),
    member('sm2', 'sequence-manager'),
    member('sm3', 'sequence-manager', [reviewer('c')]),
  ]);
  const node = factory('f', [fm, member('mine', 'adhoc')]);
  const plans = [
    plan('a', { sequenceId: 's1', status: 'coding' }),
    plan('b', { sequenceId: 's1', status: 'coding' }),
    plan('d', { sequenceId: 's1', status: 'done' }),
    plan('c', { sequenceId: 's3', status: 'review' }),
  ];
  const board = buildFactoryBoard(node, plans, [sequence('s1', 0), sequence('s3', 1)]);
  return floorRows({ board, managers: [memberRow(fm)], hasSwitcher: false, bannerOpenable: true, ...extra });
}

const walk = (rows: FloorRow[], from: string, ...dirs: ('up' | 'down' | 'left' | 'right')[]) =>
  dirs.reduce<string | null>((at, dir) => nextFloorStop(rows, at, dir), from);

describe('floor pad navigation', () => {
  it('runs a lane head -> In progress -> Review -> Ready, skipping the empty Review column', () => {
    const rows = floor();
    expect(walk(rows, id.member('sm1'), 'right')).toBe(id.laneQueued('sm1'));
    expect(walk(rows, id.member('sm1'), 'right', 'right', 'right')).toBe(id.member('w-a'));
    expect(walk(rows, id.member('w-a'), 'right')).toBe(id.member('w-b'));
    expect(walk(rows, id.member('w-b'), 'right')).toBe(id.member('w-d'));
    expect(walk(rows, id.member('w-d'), 'right')).toBe(id.member('w-d'));
  });

  it('moves lane to lane keeping the column, falling back left to the head of an empty band', () => {
    const rows = floor();
    expect(walk(rows, id.member('w-d'), 'down')).toBe(id.member('sm2'));
    expect(walk(rows, id.member('sm2'), 'down')).toBe(id.member('sm3'));
    expect(walk(rows, id.member('w-d'), 'down', 'down')).toBe(id.member('sm3'));
    // Review (column 2) into a band with only its head: the nearest column to the left.
    expect(walk(rows, id.member('r-c'), 'up')).toBe(id.member('sm2'));
    expect(walk(rows, id.member('w-b'), 'down', 'down')).toBe(id.member('sm3'));
  });

  it('puts the sequence picker on one row between the managers and the lanes, walked left to right', () => {
    const rows = floor({ available: [{ id: 's1' }, { id: 's2' }] });
    expect(walk(rows, id.member('fm'), 'down')).toBe(id.pickSequence('s1'));
    expect(walk(rows, id.pickSequence('s1'), 'right')).toBe(id.pickSequence('s2'));
    expect(walk(rows, id.pickSequence('s2'), 'down')).toBe(id.member('sm1'));
    expect(walk(floor(), id.member('fm'), 'down')).toBe(id.member('sm1'));
  });

  it('goes from the top lane up through the managers and the banner to the header', () => {
    const rows = floor();
    expect(walk(rows, id.member('w-b'), 'up')).toBe(id.member('fm'));
    expect(walk(rows, id.member('fm'), 'up')).toBe(id.banner);
    expect(walk(rows, id.banner, 'up')).toBe(id.newFactory);
    expect(walk(rows, id.newFactory, 'right', 'right')).toBe(id.settings);
    expect(walk(rows, id.pause, 'up')).toBe(id.pause);
  });

  it('skips a banner whose asker is gone and a lane with no plans directory has no counters', () => {
    const rows = floor({ bannerOpenable: false, hasSwitcher: true });
    expect(rows[0].map(s => s.id)).toEqual([id.switcher, id.newFactory, id.pause, id.settings]);
    expect(walk(rows, id.member('fm'), 'up')).toBe(id.switcher);
    expect(walk(rows, id.member('sm2'), 'right')).toBe(id.member('sm2'));
  });

  it('reaches the attached sessions and then the rail below the board, live asks only', () => {
    const rail = { open: [{ sessionId: 'gone', askerLive: false }, { sessionId: 'sm1', askerLive: true }], settled: [{}] };
    const rows = floor({ rail });
    expect(walk(rows, id.member('sm3'), 'down')).toBe(id.member('mine'));
    expect(walk(rows, id.member('mine'), 'down')).toBe(id.railAsk('sm1'));
    expect(walk(rows, id.railAsk('sm1'), 'down')).toBe(id.railSettled);
    expect(walk(rows, id.railSettled, 'down')).toBe(id.railSettled);
  });

  it('without a rail the attached row is the bottom edge', () => {
    const rows = floor();
    expect(walk(rows, id.member('mine'), 'down')).toBe(id.member('mine'));
  });

  it('ends on the event log toggle below the rail, only while there is a log', () => {
    const rows = floor({ log: true, rail: { open: [{ sessionId: 'sm1', askerLive: true }], settled: [] } });
    expect(walk(rows, id.member('mine'), 'down', 'down')).toBe(id.log);
    expect(walk(rows, id.log, 'down')).toBe(id.log);
    expect(floor({ log: false }).flat().map(stop => stop.id)).not.toContain(id.log);
  });

  it('lands on the first stop when focus is outside the floor', () => {
    expect(nextFloorStop(floor(), null, 'down')).toBe(id.newFactory);
    expect(nextFloorStop(floor(), 'member:elsewhere', 'left')).toBe(id.newFactory);
  });
});
