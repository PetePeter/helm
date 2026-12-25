/**
 * Plan screen sequence UX tests.
 *
 * @vitest-environment jsdom
 */
import { mount, flushPromises } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PlanScreen from '../renderer/components/panels/PlanScreen.vue';
import { planListState } from '../renderer/plans/plan-list-state.js';
import type { PlanItem, PlanSequence } from '../src/types/plan.js';

const item: PlanItem = {
  id: 'plan-1',
  humanId: 'P-0001',
  dirPath: 'X:\\coding\\gamepad-cli-hub',
  title: 'Selected plan',
  description: 'Plan body',
  status: 'ready',
  sequenceId: 'seq-1',
  createdAt: 1,
  updatedAt: 1,
};

const sequence: PlanSequence = {
  id: 'seq-1',
  dirPath: item.dirPath,
  title: 'Sequence A',
  missionStatement: 'Mission',
  order: 0,
  createdAt: 1,
  updatedAt: 1,
};

function mountScreen(overrides?: Record<string, unknown>) {
  return mount(PlanScreen, {
    props: {
      visible: true,
      dirPath: item.dirPath,
      items: [item],
      deps: [],
      sequences: [sequence],
      layout: { nodes: [{ id: item.id, x: 10, y: 10 }], edges: [], width: 800, height: 600 },
      selectedId: item.id,
      ...overrides,
    },
  });
}

describe('PlanScreen sequence UX', () => {
  beforeEach(() => {
    (window as any).gamepadCli = {};
    Object.assign(planListState, { dirPath: item.dirPath, view: 'canvas' });
  });

  it('emits assignSequence(null) when unlink icon is clicked', async () => {
    const wrapper = mountScreen();
    await flushPromises();
    await wrapper.find('.plan-node__unlink').trigger('click');
    expect(wrapper.emitted('assignSequence')?.[0]).toEqual([item.id, null]);
  });
});
