import { afterEach, expect, it, vi } from 'vitest';
import type { Walkthrough } from '../src/types/walkthrough.js';
import { useWalkthroughStore } from '../renderer/stores/walkthrough';

afterEach(() => vi.unstubAllGlobals());

function setup() {
  let publish!: (record: Walkthrough) => void;
  const unsubscribe = vi.fn();
  const walkthrough = {
    walkthroughSetViewedStep: vi.fn(async () => {}),
    walkthroughList: async () => [],
    onWalkthroughChanged(callback: typeof publish) {
      publish = callback;
      return unsubscribe;
    },
  };
  vi.stubGlobal('window', { helm: { walkthrough } });
  const store = useWalkthroughStore();

  const record: Walkthrough = {
    id: 'walk', sessionId: 'owner', title: 'Checkout', targetDir: '/repo', source: 'live',
    layout: 'frame', status: 'running', createdAt: 1, steps: [],
  };
  return { store, record, publish, unsubscribe };
}

it('ignores a late end for a previous walkthrough in the same session', () => {
  const { store, record, publish } = setup();
  publish(record);
  const current = { ...record, id: 'next' };
  publish(current);
  publish({ ...record, status: 'ended' });
  expect(store.active('owner')).toEqual(current);
  store.$dispose();
});

it('tracks live steps by session, replaces updated snapshots and releases the listener', async () => {
  const { store, record, publish, unsubscribe } = setup();
  const loading = store.load('owner');
  const step = { id: 'pay', index: 1, label: 'Pay', intent: 'Confirm', path: 'Cart', note: '', outcome: 'pending' } as const;
  publish({ ...record, steps: [step] });
  await loading; // The older, empty list must not erase the live step.
  expect(store.currentStep('owner')).toEqual(step);
  expect(store.steps('other')).toEqual([]);
  publish({ ...record, steps: [{ ...step, outcome: 'pass' }] });
  expect(store.steps('owner')).toEqual([{ ...step, outcome: 'pass' }]);
  publish({ ...record, status: 'ended' });
  expect(store.active('owner')).toBeNull();
  expect(store.displayed('owner')?.status).toBe('ended');
  store.$dispose();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it('keeps rapid seeks ahead of stale events and follows again after jumping live', async () => {
  const { store, record, publish } = setup();
  const steps = ['a', 'b', 'c', 'd'].map((id, index) => ({
    id, index: index + 1, label: id, intent: '', path: '', note: '', outcome: 'pending' as const,
  }));
  publish({ ...record, steps: steps.slice(0, 3) });
  const first = store.seek('owner', 'b');
  const second = store.seek('owner', 'a');
  publish({ ...record, steps, liveStepId: 'd', userViewedStepId: 'b' });
  expect(store.viewedStep('owner')?.id).toBe('a');
  publish({ ...record, steps, liveStepId: 'd', userViewedStepId: 'a' });
  await Promise.all([first, second]);
  expect(store.currentStep('owner')?.id).toBe('d');
  expect(store.viewedStep('owner')?.id).toBe('a');
  const jump = store.seek('owner', null);
  expect(store.viewedStep('owner')?.id).toBe('d');
  publish({ ...record, steps, liveStepId: 'd', userViewedStepId: 'd' });
  await jump;
  expect(store.viewedStep('owner')).toEqual(store.currentStep('owner'));
  store.$dispose();
});

it('clears drafts on live end and when a reload finds no active walkthrough', async () => {
  const { store, record, publish } = setup();
  publish(record);
  store.drafts.set('owner', 'keep me');
  publish({ ...record, title: 'Updated' });
  expect(store.drafts.get('owner')).toBe('keep me');
  publish({ ...record, status: 'ended' });
  expect(store.drafts.has('owner')).toBe(false);
  publish({ ...record, id: 'next' });
  store.drafts.set('owner', 'another');
  await store.load('owner');
  expect(store.drafts.has('owner')).toBe(false);
  store.$dispose();
});
