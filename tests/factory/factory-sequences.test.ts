/** The one rule for a factory's sequences: its persisted list plus its live members' sequences. */
import { describe, expect, it } from 'vitest';
import { factorySequenceProgress, selectFactoryPlans } from '../../src/session/factory-sequences.js';
import type { PlanItem } from '../../src/types/plan.js';
import { member } from '../factory-test-data.js';

function plan(id: string, extra: Partial<PlanItem> = {}): PlanItem {
  return { id, dirPath: 'X:/repo', title: id, description: '', status: 'planning', createdAt: 1, updatedAt: 1, ...extra };
}

describe('factory sequences', () => {
  it('keeps counting a listed sequence after its members closed (UAT4: was 0/0)', () => {
    const plans = [plan('a', { sequenceId: 's1', status: 'done' }), plan('b', { sequenceId: 's1', status: 'done' })];
    expect(factorySequenceProgress({ sequenceIds: ['s1'], members: [] }, plans)).toEqual({ done: 1, total: 1 });
    expect(selectFactoryPlans({ sequenceIds: ['s1'], members: [] }, plans).map(p => p.id)).toEqual(['a', 'b']);
  });

  it('counts a queued sequence with nothing done, even before it has plans, as 0/1', () => {
    expect(factorySequenceProgress({ sequenceIds: ['s1'], members: [] }, [plan('a', { sequenceId: 's1' })])).toEqual({ done: 0, total: 1 });
    expect(factorySequenceProgress({ sequenceIds: ['empty'], members: [] }, [])).toEqual({ done: 0, total: 1 });
  });

  it('omits archived unfinished plans while retaining archived completions and their sequences', () => {
    const unfinished = plan('archived-open', { sequenceId: 's2', status: 'ready', archivedAt: 10 });
    const completed = plan('archived-done', { sequenceId: 's1', status: 'done', archivedAt: 11 });
    const members = [member('fm', 'factory-manager', [{ ...member('w', 'worker'), planId: unfinished.id }])];
    const factory = { sequenceIds: ['s1'], members };

    expect(selectFactoryPlans(factory, [unfinished, completed])).toEqual([completed]);
    expect(factorySequenceProgress(factory, [unfinished, completed])).toEqual({ done: 1, total: 2 });
  });

  it('unions the list with live members\' sequences without double counting', () => {
    const members = [member('fm', 'factory-manager', [{ ...member('w', 'worker'), planId: 'a' }, { ...member('w2', 'worker'), planId: 'c' }])];
    const plans = [plan('a', { sequenceId: 's1' }), plan('c', { sequenceId: 's2', status: 'done' }), plan('x', { sequenceId: 's3' })];
    expect(factorySequenceProgress({ sequenceIds: ['s1'], members }, plans)).toEqual({ done: 1, total: 2 });
  });
});
