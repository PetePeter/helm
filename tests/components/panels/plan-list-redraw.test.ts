/**
 * A changed plan reloads every plan as new objects. The list must then redraw
 * only the rows that look different, and never leave one of those stale.
 *
 * @vitest-environment jsdom
 */
import { mount, type VueWrapper } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// A row asks for its display title once per draw, so the calls name the rows drawn.
const drawn = vi.hoisted(() => [] as string[]);
vi.mock('../../../renderer/types.js', async (original) => {
  const actual = await original<typeof import('../../../renderer/types.js')>();
  return { ...actual, getDisplayTitle: (title: string, type?: never) => { drawn.push(title); return actual.getDisplayTitle(title, type); } };
});

import PlanListView from '../../../renderer/components/panels/PlanListView.vue';
import { loadPlanListView, planListState } from '../../../renderer/plans/plan-list-state.js';
import { state } from '../../../renderer/state.js';
import type { PlanDependency, PlanItem, PlanSequence } from '../../../src/types/plan.js';

interface Folder { items: PlanItem[]; deps: PlanDependency[]; sequences: PlanSequence[] }

const plan = (id: string, over: Partial<PlanItem> = {}): PlanItem =>
  ({ id, humanId: `P-${id}`, dirPath: 'd', title: `Plan ${id}`, description: 'text', status: 'ready', createdAt: 0, updatedAt: 0, ...over });
const seq = (id: string, title: string, order: number): PlanSequence =>
  ({ id, dirPath: 'd', title, missionStatement: '', order, createdAt: 0, updatedAt: 0 });

vi.stubGlobal('CSS', { escape: (text: string) => text }); // jsdom has none

let folder: Folder;
let wrapper: VueWrapper;
const props = (selectedId: string | null = null) => {
  // Structured clone: like IPC, every reload delivers all-new objects.
  const fresh = structuredClone(folder);
  return { ...fresh, visibleIds: new Set(fresh.items.map(i => i.id)), selectedId };
};
/** Reload the folder and return the titles of the rows that were drawn again. */
async function reload(change: () => void = () => {}, selectedId: string | null = null): Promise<string[]> {
  change();
  drawn.length = 0;
  await wrapper.setProps(props(selectedId));
  return [...drawn].sort();
}
const row = (id: string) => wrapper.get(`[data-plan-id="${id}"]`);
const order = () => wrapper.findAll('.pl-row').map(r => r.attributes('data-plan-id'));
const item = (id: string) => folder.items.find(i => i.id === id)!;

describe.each(['outline', 'status'] as const)('PlanListView redraws in %s mode', (mode) => {
  beforeEach(() => {
    localStorage.clear();
    planListState.dirPath = '';
    loadPlanListView('d');
    planListState.mode = mode;
    planListState.folded = new Set();
    state.sessions = [{ id: 's1', name: 'Alpha', cliType: 'x', processId: 1 }, { id: 's2', name: 'Beta', cliType: 'x', processId: 1 }];
    folder = {
      items: [plan('a', { sequenceId: 'S1' }), plan('b', { sequenceId: 'S1' }), plan('c'), plan('d')],
      deps: [{ fromId: 'a', toId: 'c' }],
      sequences: [seq('S1', 'First', 0), seq('S2', 'Second', 1)],
    };
    wrapper = mount(PlanListView, { props: props() });
  });

  it('draws nothing again when the reload brings the same content', async () => {
    expect(await reload()).toEqual([]);
  });

  it('draws only the changed plan again', async () => {
    expect(await reload(() => { item('d').title = 'Renamed'; })).toEqual(['Renamed']);
    expect(row('d').text()).toContain('Renamed');
  });

  it('updates the row waiting on a plan that is done or renamed', async () => {
    expect(await reload(() => { item('a').status = 'done'; item('a').title = 'New name'; })).toEqual(['New name', 'Plan c']);
    expect(row('c').get('.pl-dep').classes()).toContain('pl-dep--done');
    expect(row('c').get('.pl-dep').attributes('title')).toBe('Waits on New name');
  });

  it('shows added and removed links on both ends', async () => {
    expect(await reload(() => { folder.deps = [{ fromId: 'd', toId: 'b' }]; })).toEqual(['Plan a', 'Plan b', 'Plan c', 'Plan d']);
    expect(row('c').findAll('.pl-dep')).toHaveLength(0);
    expect(row('b').get('.pl-dep').text()).toContain('P-d');
    expect(row('d').get('.pl-dep').text()).toBe('→ 1');
  });

  it('follows a sequence move and a sequence rename', async () => {
    await reload(() => { item('d').sequenceId = 'S2'; });
    expect(row('d').find('.pl-row__seqbar').exists()).toBe(true);
    await reload(() => { folder.sequences[0]!.title = 'Other name'; });
    expect((mode === 'outline' ? row('c').get('.pl-dep') : row('a').get('.pl-pill')).text()).toContain('Other name');
  });

  it('shows a second session on a plan, and its new name without a reload', async () => {
    await reload(() => { item('d').sessionClaims = [{ sessionId: 's1', claimedAt: 1 }, { sessionId: 's2', claimedAt: 2 }]; });
    expect(row('d').get('.plan-team').text()).toBe('Alpha +1');
    state.sessions = state.sessions.map(s => (s.id === 's1' ? { ...s, name: 'Gamma' } : s));
    await wrapper.vm.$nextTick();
    expect(row('d').get('.plan-team').text()).toBe('Gamma +1');
  });

  it('drops an archived plan and keeps the order of the rest', async () => {
    const before = order();
    await reload(() => { folder.items = folder.items.filter(i => i.id !== 'b'); });
    expect(order()).toEqual(before.filter(id => id !== 'b'));
  });

  it('marks the selection and its chain, and clears the old one', async () => {
    expect(await reload(undefined, 'a')).toContain('Plan a');
    expect(row('a').classes()).toContain('pl-row--selected');
    expect(row('c').classes()).toContain('pl-row--down');
    await reload(undefined, 'd');
    expect(row('a').classes()).not.toContain('pl-row--selected');
    expect(row('c').classes()).not.toContain('pl-row--down');
  });

  it('ends a burst of changes on the last state', async () => {
    for (let i = 1; i <= 5; i++) { item('b').title = `v${i}`; void wrapper.setProps(props()); }
    await wrapper.vm.$nextTick();
    expect(row('b').text()).toContain('v5');
  });
});

it('folds and unfolds a branch from its row', async () => {
  localStorage.clear();
  planListState.dirPath = '';
  loadPlanListView('d');
  folder = { items: [plan('a'), plan('b')], deps: [{ fromId: 'a', toId: 'b' }], sequences: [] };
  wrapper = mount(PlanListView, { props: props() });
  await row('a').get('.pl-fold').trigger('click');
  expect(order()).toEqual(['a']);
  expect(row('a').text()).toContain('1 hidden · 1 open');
  expect(row('a').attributes('aria-expanded')).toBe('false');
  await row('a').get('.pl-fold').trigger('click');
  expect(order()).toEqual(['a', 'b']);
});
