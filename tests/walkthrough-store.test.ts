import { afterEach, expect, it, vi } from 'vitest';
import type { Walkthrough } from '../src/types/walkthrough.js';
import { useWalkthroughStore } from '../renderer/stores/walkthrough';

afterEach(() => vi.unstubAllGlobals());

function setup() {
  let publish!: (record: Walkthrough) => void;
  const unsubscribe = vi.fn();
  const walkthrough = {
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
  store.$dispose();
  expect(unsubscribe).toHaveBeenCalledOnce();
});
