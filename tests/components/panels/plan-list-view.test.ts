/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import PlanListView from '../../../renderer/components/panels/PlanListView.vue';
import { loadPlanListView, planListState } from '../../../renderer/plans/plan-list-state.js';
import type { PlanItem, PlanSequence } from '../../../src/types/plan.js';

const plan = (id: string, status: PlanItem['status'], sequenceId?: string): PlanItem =>
  ({ id, humanId: `P-${id}`, dirPath: 'd', title: `Plan ${id}`, description: '', status, sequenceId, createdAt: 0, updatedAt: 0 } as PlanItem);
const sequences: PlanSequence[] = [{ id: 'S1', dirPath: 'd', title: 'List view', missionStatement: 'Ship it', sharedMemory: '', order: 0, createdAt: 0, updatedAt: 0 }];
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

  it('highlights the selected chain and draws the focus graph', () => {
    const wrapper = mountList('b');
    expect(wrapper.find('[data-plan-id="a"]').classes()).toContain('pl-row--up');
    expect(wrapper.find('[data-plan-id="c"]').classes()).toContain('pl-row--down');
    expect(wrapper.findAll('.pl-node')).toHaveLength(3);
    expect(wrapper.findAll('.pl-lane')).toHaveLength(2);
  });

  it('arrow keys select the next row; Enter edits', async () => {
    const wrapper = mountList('a');
    await wrapper.find('.pl').trigger('keydown', { key: 'ArrowDown' });
    expect(wrapper.emitted('nodeClick')?.[0]).toEqual(['b']);
    await wrapper.find('.pl').trigger('keydown', { key: 'Enter' });
    expect(wrapper.emitted('editNode')?.[0]).toEqual(['a']);
  });

  it('status mode groups by state with a sequence pill', async () => {
    const wrapper = mountList();
    await wrapper.findAll('.pl-seg button')[1].trigger('click');
    expect(wrapper.findAll('.pl-group').map(g => g.text())).toEqual(['▾ Coding · 1', '▾ Ready · 1', '▸ Done · 1']);
    expect(wrapper.find('[data-plan-id="b"] .pl-pill').text()).toBe('List view');
  });
});
