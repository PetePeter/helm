/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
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

  it('shows the lead plus the others, then the next lead when the first leaves', async () => {
    const wrapper = mountShared('s1', 's2', 's3');
    expect(wrapper.find('[data-plan-id="b"] .plan-team').text()).toBe('Alpha +2');
    await wrapper.setProps({ items: [shared('s2', 's3')] });
    expect(wrapper.find('[data-plan-id="b"] .plan-team').text()).toBe('Beta +1');
  });

  it('adds nothing to the row of a plan one session holds', () => {
    expect(mountShared('s1').find('.plan-team').exists()).toBe(false);
  });

  it('never shows the id of a session that is gone', () => {
    expect(mountShared('gone-id', 's2').find('.plan-team').text()).toBe('Unknown session +1');
  });
});

describe('PlanListView list/chain splitter', () => {
  beforeEach(() => { localStorage.clear(); planListState.dirPath = ''; loadPlanListView(`dir-${Math.random()}`); });

  it('drags the chain pane wider and persists the width app-wide', async () => {
    const wrapper = mountList('b');
    await flushPromises(); // the composable binds to the refs in a watcher
    const pane = wrapper.find('.pl-graph').element as HTMLElement;
    pane.getBoundingClientRect = () => ({ width: 300 } as DOMRect);
    wrapper.find('.pl-splitter').element.dispatchEvent(new MouseEvent('mousedown', { clientX: 500, bubbles: true }));
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 400 }));
    document.dispatchEvent(new MouseEvent('mouseup'));
    expect(pane.style.width).toBe('400px');
    expect(localStorage.getItem('plan-list:graph-width')).toBe('400');
  });

  it('restores the saved width on mount', async () => {
    localStorage.setItem('plan-list:graph-width', '360');
    const wrapper = mountList('b');
    await flushPromises();
    expect((wrapper.find('.pl-graph').element as HTMLElement).style.width).toBe('360px');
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

  it('edits a sequence from its header', async () => {
    const wrapper = mountWith(null);
    await wrapper.find('.pl-seq button[title="Edit sequence"]').trigger('click');
    expect(wrapper.emitted('editSequence')?.[0]).toEqual(['S1']);
  });
});
