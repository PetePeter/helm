/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import PlanListView from '../../../renderer/components/panels/PlanListView.vue';
import { loadPlanListView, planListState } from '../../../renderer/plans/plan-list-state.js';
import { state } from '../../../renderer/state.js';
import type { PlanItem, PlanSequence } from '../../../src/types/plan.js';

const plan = (id: string, status: PlanItem['status'], sequenceId?: string): PlanItem =>
  ({ id, humanId: `P-${id}`, dirPath: 'd', title: `Plan ${id}`, description: '', status, sequenceId, createdAt: 0, updatedAt: 0 } as PlanItem);
const sequences: PlanSequence[] = [{ id: 'S1', dirPath: 'd', title: 'List view', missionStatement: 'Ship it', order: 0, createdAt: 0, updatedAt: 0 }];
const items = [plan('a', 'done', 'S1'), plan('b', 'coding', 'S1'), plan('c', 'ready')];
const deps = [{ fromId: 'a', toId: 'b' }, { fromId: 'b', toId: 'c' }];

function mountList(selectedId: string | null = null) {
  return mount(PlanListView, {
    props: { items, deps, sequences, visibleIds: new Set(items.map(i => i.id)), selectedId },
  });
}

describe('PlanListView', () => {
  beforeEach(() => {
    localStorage.clear();
    planListState.dirPath = '';
    loadPlanListView(`dir-${Math.random()}`);
  });

  it('shows sequence boxes and names the sequence a dependency leaves', () => {
    const wrapper = mountList();
    expect(wrapper.findAll('.pl-seq').map(s => s.find('.pl-seq__title').text())).toEqual(['List view', 'No sequence']);
    const c = wrapper.find('[data-plan-id="c"]');
    expect(c.find('.pl-dep').text()).toContain('P-b');
    expect(c.find('.pl-dep').text()).toContain('List view');
  });

  it('arrow keys select the next row; Enter edits', async () => {
    const wrapper = mountList('a');
    await wrapper.find('.pl').trigger('keydown', { key: 'ArrowDown' });
    expect(wrapper.emitted('nodeClick')?.[0]).toEqual(['b']);
    await wrapper.find('.pl').trigger('keydown', { key: 'Enter' });
    expect(wrapper.emitted('editNode')?.[0]).toEqual(['a']);
  });
});

describe('PlanListView shared plans', () => {
  beforeEach(() => {
    planListState.dirPath = '';
    loadPlanListView(`dir-${Math.random()}`);
    state.sessions = [['s1', 'Alpha'], ['s2', 'Beta'], ['s3', 'Gamma']].map(([id, name]) => ({ id: id!, name: name!, cliType: 'claude-code', processId: 1 }));
  });
  const shared = (...ids: string[]): PlanItem =>
    ({ ...plan('b', 'coding'), sessionId: ids[0], sessionClaims: ids.map((sessionId, i) => ({ sessionId, claimedAt: i })) });
  const mountShared = (...ids: string[]) => mount(PlanListView, {
    props: { items: [shared(...ids)], deps: [], sequences: [], visibleIds: new Set(['b']), selectedId: null },
  });

  it('never shows the id of a session that is gone', () => {
    expect(mountShared('gone-id', 's2').find('.plan-team').text()).toBe('Unknown session +1');
  });
});

describe('PlanListView linking without drag', () => {
  beforeEach(() => { planListState.dirPath = ''; loadPlanListView(`dir-${Math.random()}`); });
  const mountWith = (selectedId: string | null) => mount(PlanListView, {
    props: { items, deps, sequences, visibleIds: new Set(items.map(i => i.id)), selectedId },
  });

  it('moves the selected plan to a sequence or out of one', async () => {
    const wrapper = mountWith('c');
    await wrapper.find('select[aria-label="Move to sequence"]').setValue('S1');
    expect(wrapper.emitted('assignSequence')?.[0]).toEqual(['c', 'S1']);
  });
});
