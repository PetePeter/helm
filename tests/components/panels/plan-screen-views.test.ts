/**
 * The planner draws only the view on show: the canvas costs a card per plan,
 * so it must not exist behind the list, and must come back whole.
 *
 * @vitest-environment jsdom
 */
import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PlanScreen from '../../../renderer/components/panels/PlanScreen.vue';
import { planListState, setPlanListOption } from '../../../renderer/plans/plan-list-state.js';
import { computeLayout } from '../../../renderer/plans/plan-layout.js';
import type { PlanItem } from '../../../src/types/plan.js';

const DIR = '/home/project';
const plan = (id: string): PlanItem =>
  ({ id, humanId: `P-${id}`, dirPath: DIR, title: `Plan ${id}`, description: '', status: 'ready', createdAt: 0, updatedAt: 0 });
const items = ['a', 'b', 'c'].map(plan);
const deps = [{ fromId: 'a', toId: 'b' }];
const mountScreen = () => mount(PlanScreen, {
  props: { visible: true, dirPath: DIR, items, deps, layout: computeLayout(items, deps), selectedId: 'b' },
});

describe('PlanScreen views', () => {
  beforeEach(() => {
    localStorage.clear();
    planListState.dirPath = '';
  });

  it('draws no canvas behind the list, and every card and link once switched to it', async () => {
    const wrapper = mountScreen();
    expect(wrapper.findAll('.pl-row')).toHaveLength(3);
    expect(wrapper.findAll('.plan-node')).toHaveLength(0);

    setPlanListOption('view', 'canvas');
    await wrapper.vm.$nextTick();
    expect(wrapper.findAll('.plan-node').map(node => node.attributes('data-id')).sort()).toEqual(['a', 'b', 'c']);
    expect(wrapper.findAll('.plan-arrow')).toHaveLength(1);
    expect(wrapper.get('.plan-node[data-id="b"]').classes()).toContain('plan-node--selected');
  });

  it('keeps the canvas zoom and position over a visit to the list', async () => {
    const wrapper = mountScreen();
    planListState.view = 'canvas';
    await wrapper.vm.$nextTick();
    const viewBox = () => wrapper.get('.plan-canvas > svg').attributes('viewBox');
    const opened = viewBox();
    wrapper.get('.plan-canvas').element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, clientX: 10, clientY: 10, cancelable: true }));
    await wrapper.vm.$nextTick();
    const zoomed = viewBox();
    expect(zoomed).not.toBe(opened);

    planListState.view = 'list';
    await wrapper.vm.$nextTick();
    planListState.view = 'canvas';
    await wrapper.vm.$nextTick();
    expect(viewBox()).toBe(zoomed);
  });

  describe('when the window is resized behind the list', () => {
    let resizeTo: (width: number, height: number) => void;
    beforeEach(() => {
      vi.stubGlobal('ResizeObserver', class {
        constructor(callback: (entries: unknown[]) => void) {
          resizeTo = (width, height) => callback([{ contentRect: { width, height } }]);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      });
    });
    afterEach(() => vi.unstubAllGlobals());

    /** Canvas at 800x600 and zoomed in, then the list: ready to come back at another size. */
    async function zoomThenList() {
      const wrapper = mountScreen();
      const show = async (view: 'canvas' | 'list') => { planListState.view = view; await wrapper.vm.$nextTick(); };
      const resize = async (w: number, h: number) => { resizeTo(w, h); await wrapper.vm.$nextTick(); };
      const box = () => wrapper.get('.plan-canvas > svg').attributes('viewBox')!.split(' ').map(Number);
      await show('canvas');
      await resize(800, 600);
      wrapper.get('.plan-canvas').element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, clientX: 10, clientY: 10, cancelable: true }));
      await wrapper.vm.$nextTick();
      const zoomed = box();
      await show('list');
      return { wrapper, show, resize, box, zoomed };
    }

    it('keeps zoom and top-left, and shows canvas for the new size', async () => {
      const { show, resize, box, zoomed: [x, y, w, h] } = await zoomThenList();
      await show('canvas');
      await resize(0, 0); // laid out later: a sizeless report must not lose the old size
      await resize(1200, 300);
      const now = box();
      expect(now[0]).toBe(x);
      expect(now[1]).toBe(y);
      expect(now[2]).toBeCloseTo(w * 1.5);
      expect(now[3]).toBeCloseTo(h * 0.5);
    });

    it('opens another folder at its own first view', async () => {
      const { wrapper, show, resize, box } = await zoomThenList();
      await wrapper.setProps({ dirPath: '/home/other' });
      await show('canvas');
      await resize(1200, 300);

      planListState.dirPath = '';
      const fresh = mount(PlanScreen, { props: { ...wrapper.props(), dirPath: '/home/fresh' } as never });
      planListState.view = 'canvas';
      await fresh.vm.$nextTick();
      resizeTo(1200, 300);
      await fresh.vm.$nextTick();
      expect(box()).toEqual(fresh.get('.plan-canvas > svg').attributes('viewBox')!.split(' ').map(Number));
    });
  });
});
