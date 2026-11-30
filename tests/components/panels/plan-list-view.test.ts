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

describe('PlanListView linking without drag', () => {
  beforeEach(() => { planListState.dirPath = ''; loadPlanListView(`dir-${Math.random()}`); });
  const contexts = [
    { id: 'k1', title: 'Spec', type: 'doc', permission: 'readonly', content: '', planIds: ['b'], sequenceIds: [] },
    { id: 'k2', title: 'Notes', type: 'doc', permission: 'writable', content: '', planIds: [], sequenceIds: [] },
  ] as never[];
  const mountWith = (selectedId: string | null) => mount(PlanListView, {
    props: { items, deps, sequences, visibleIds: new Set(items.map(i => i.id)), selectedId, contexts },
  });

  it('moves the selected plan to a sequence or out of one', async () => {
    const wrapper = mountWith('c');
    await wrapper.find('select[aria-label="Move to sequence"]').setValue('S1');
    expect(wrapper.emitted('assignSequence')?.[0]).toEqual(['c', 'S1']);
  });

  it('lists bound contexts with unbind, and binds an unbound one', async () => {
    const wrapper = mountWith('b');
    expect(wrapper.findAll('.pl-ctx').map(c => c.find('.pl-ctx__title').text())).toEqual(['Spec']);
    await wrapper.find('.pl-ctx .pl-chip').trigger('click');
    expect(wrapper.emitted('contextUnbind')?.[0]).toEqual(['k1', 'plan', 'b']);
    await wrapper.find('select[aria-label="Bind a context"]').setValue('k2');
    expect(wrapper.emitted('contextBind')?.[0]).toEqual(['k2', 'plan', 'b']);
  });

  it('edits a sequence from its header', async () => {
    const wrapper = mountWith(null);
    await wrapper.find('.pl-seq button[title="Edit sequence"]').trigger('click');
    expect(wrapper.emitted('editSequence')?.[0]).toEqual(['S1']);
  });
});
