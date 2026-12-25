import { describe, expect, it } from 'vitest';
import { buildFactoryBoard, memberRow } from '../renderer/factory/factory-board.js';
import { floorFocusId as id, floorRows, nextFloorStop, type FloorLayoutInput, type FloorRow } from '../renderer/factory/factory-floor-nav.js';
import type { PlanItem, PlanSequence } from '../src/types/plan.js';
import { factory, member } from './factory-test-data.js';

function plan(planId: string, extra: Partial<PlanItem> = {}): PlanItem {
  return { id: planId, dirPath: 'X:/repo', title: `t-${planId}`, description: '', status: 'planning', createdAt: 1, updatedAt: 1, ...extra };
}
const sequence = (seqId: string, order: number): PlanSequence =>
  ({ id: seqId, dirPath: 'X:/repo', title: `seq-${seqId}`, missionStatement: '', order, createdAt: 1, updatedAt: 1 });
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
  it('moves lane to lane keeping the column, falling back left to the head of an empty band', () => {
    const rows = floor();
    expect(walk(rows, id.member('w-d'), 'down')).toBe(id.member('sm2'));
    expect(walk(rows, id.member('sm2'), 'down')).toBe(id.member('sm3'));
    expect(walk(rows, id.member('w-d'), 'down', 'down')).toBe(id.member('sm3'));
    // Review (column 2) into a band with only its head: the nearest column to the left.
    expect(walk(rows, id.member('r-c'), 'up')).toBe(id.member('sm2'));
    expect(walk(rows, id.member('w-b'), 'down', 'down')).toBe(id.member('sm3'));
  });

  it('the remove X ends the head of a listed band: reached with right, never by walking up or down past other stops', () => {
    const sm = member('sm', 'sequence-manager', [worker('a')], { sequenceId: 's1' });
    const node = factory('f', [member('fm', 'factory-manager', [sm])], { sequenceIds: ['s1', 's2'] });
    const board = buildFactoryBoard(node, [plan('a', { sequenceId: 's1', status: 'coding' })], [sequence('s1', 0), { ...sequence('s2', 1), dirPath: '' }]);
    const rows = floorRows({ board, managers: [], hasSwitcher: false, bannerOpenable: false });
    expect(walk(rows, id.settings, 'down')).toBe(id.member('sm'));
    expect(walk(rows, id.laneDone('sm'), 'right')).toBe(id.laneRemove('sm'));
    expect(walk(rows, id.laneRemove('sm'), 'right')).toBe(id.member('w-a'));
    expect(walk(rows, id.member('sm'), 'down')).toBe(id.laneRemove('seq:s2')); // its only stop
  });

  it('skips a banner whose asker is gone and a lane with no plans directory has no counters', () => {
    const rows = floor({ bannerOpenable: false, hasSwitcher: true });
    expect(rows[0].map(s => s.id)).toEqual([id.switcher, id.newFactory, id.pause, id.settings]);
    expect(walk(rows, id.member('fm'), 'up')).toBe(id.switcher);
    expect(walk(rows, id.member('sm2'), 'right')).toBe(id.member('sm2'));
  });
});
