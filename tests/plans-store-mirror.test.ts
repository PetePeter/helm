import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { setPlanDataSource, usePlansStore } from '../renderer/stores/plans.js';
import type { PlanItem } from '../src/types/plan.js';

const plan = (id: string, dirPath: string, title = id): PlanItem =>
  ({ id, dirPath, title, description: '', status: 'planning', createdAt: 1, updatedAt: 1 });

describe('plans store directory mirror', () => {
  let items: PlanItem[];
  let listeners: Array<(dir: string) => void>;
  let listCalls: string[];

  beforeEach(() => {
    setActivePinia(createPinia());
    items = [plan('a', 'X:/one'), plan('b', 'X:/one'), plan('c', 'X:/two')];
    listeners = [];
    listCalls = [];
    setPlanDataSource({
      planGetItem: async id => items.find(p => p.id === id) ?? null,
      planList: async dir => { listCalls.push(dir); return items.filter(p => p.dirPath === dir); },
      planSequenceList: async () => [],
      onPlanChanged: cb => { listeners.push(cb); return () => { listeners = listeners.filter(l => l !== cb); }; },
    });
  });

  it('mirrors each directory once, whatever plan names it, and subscribes once', async () => {
    const store = usePlansStore();
    await store.trackPlans(['a', 'missing']);
    await store.trackPlans(['b', 'c']);
    expect([...store.byDir.keys()]).toEqual(['X:/one', 'X:/two']);
    expect(listCalls).toEqual(['X:/one', 'X:/two']);
    expect(listeners).toHaveLength(1);
  });

  it('reloads a mirrored directory on plan:changed and ignores others', async () => {
    const store = usePlansStore();
    await store.trackPlans(['a']);
    items.push(plan('new', 'X:/one'));
    listeners[0]('X:/elsewhere');
    listeners[0]('X:/one');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(store.byDir.get('X:/one')!.items.map(p => p.id)).toEqual(['a', 'b', 'new']);
    expect(listCalls).toEqual(['X:/one', 'X:/one']);
  });

  it('drops the subscription and the mirror on stopTracking', async () => {
    const store = usePlansStore();
    await store.trackPlans(['a']);
    store.stopTracking();
    expect(listeners).toHaveLength(0);
    expect(store.byDir.size).toBe(0);
  });
});
