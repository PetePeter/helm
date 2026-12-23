/**
 * The detached planner follows plan changes in any folder: opened on a
 * worktree it lists the whole project's plans, whose changes name the
 * project's folder.
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import PlannerPopOutWindow from '../../renderer/components/PlannerPopOutWindow.vue';
import { planListState } from '../../renderer/plans/plan-list-state.js';
import type { PlanItem } from '../../src/types/plan.js';

const PROJECT = '/repo';
const WORKTREE = '/repo.worktrees/lane';
const sharedBy = (...ids: string[]): PlanItem => ({
  id: 'p1', humanId: 'P-1', dirPath: PROJECT, title: 'Shared', description: '', status: 'coding', createdAt: 0, updatedAt: 0,
  sessionId: ids[0], sessionClaims: ids.map((sessionId, i) => ({ sessionId, claimedAt: i })),
});

let items: PlanItem[];
let planChanged: (dirPath: string) => void;
let planList: ReturnType<typeof vi.fn>;
let wrapper: VueWrapper;
const team = () => wrapper.get('[data-plan-id="p1"] .plan-team').text();

describe('PlannerPopOutWindow', () => {
  beforeEach(async () => {
    localStorage.clear();
    vi.stubGlobal('CSS', { escape: (value: string) => value }); // jsdom has none
    items = [sharedBy('a', 'b', 'c')];
    planList = vi.fn(async () => structuredClone(items));
    (window as any).sessionStore = {
      load: async () => [['a', 'Alpha'], ['b', 'Beta'], ['c', 'Gamma']].map(([id, name]) => ({ id, name, cliType: 'claude-code', processId: 1 })),
    };
    (window as any).gamepadCli = {
      sessionGetActive: async () => null,
      planList, planDeps: async () => [], planSequenceList: async () => [], planAttachmentHasAny: async () => ({}),
      onPlanChanged: (cb: (dirPath: string) => void) => { planChanged = cb; return () => {}; },
    };
    wrapper = mount(PlannerPopOutWindow, { props: { dirPath: WORKTREE }, attachTo: document.body });
    await flushPromises();
    planListState.view = 'list';
    await flushPromises();
    vi.useFakeTimers();
  });
  afterEach(() => { vi.useRealTimers(); wrapper.unmount(); vi.unstubAllGlobals(); });

  it('shows the new lead when the change names the project folder, reloading once per burst', async () => {
    expect(team()).toBe('Alpha +2');
    planList.mockClear();
    items = [sharedBy('b', 'c')];
    planChanged(PROJECT);
    planChanged(PROJECT);
    await vi.advanceTimersByTimeAsync(60);
    expect(team()).toBe('Beta +1');
    expect(planList).toHaveBeenCalledTimes(1);
  });

  it('drops a pending reload when the window closes', async () => {
    planList.mockClear();
    planChanged(PROJECT);
    wrapper.unmount();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60);
    expect(planList).not.toHaveBeenCalled();
  });
});
