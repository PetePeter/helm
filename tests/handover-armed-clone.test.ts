/**
 * Regression: arming a handover threw "Uncaught Error: An object could not be
 * cloned" in the preload's onHandoverArmed listener.
 *
 * contextBridge clones whatever a renderer callback RETURNS back into the
 * preload world, even though the preload discards it. `pending.add(id)` on the
 * reactive Set returns the Set's Vue proxy, which structured clone rejects.
 * A listener the renderer registers must therefore return something cloneable
 * (in practice: nothing).
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';

type Listener = (event: { sessionId: string; reason?: string }) => unknown;
const listeners = { armed: [] as Listener[], delivered: [] as Listener[], lost: [] as Listener[] };

// Stubbed before the composable is imported: useHandover subscribes on first use.
(globalThis as any).window.helm = {
  events: {
    onHandoverArmed: (cb: Listener) => { listeners.armed.push(cb); return () => {}; },
    onHandoverDelivered: (cb: Listener) => { listeners.delivered.push(cb); return () => {}; },
    onHandoverLost: (cb: Listener) => { listeners.lost.push(cb); return () => {}; },
  },
  delivery: { handoverList: async () => [] },
};

const { useHandover } = await import('../renderer/composables/useHandover.js');

/** What contextBridge does with a callback's return value on its way back to the preload. */
function crossBridge(value: unknown): unknown {
  return structuredClone(value);
}

describe('handover listeners registered by the renderer', () => {
  it('hand back something the context bridge can clone when a handover is armed', () => {
    const { isPending } = useHandover();

    expect(listeners.armed).toHaveLength(1);
    const returned = listeners.armed[0]({ sessionId: 'compacting' });

    expect(() => crossBridge(returned)).not.toThrow();
    expect(isPending('compacting')).toBe(true);
  });

  it('hand back something cloneable when a handover is delivered or lost', () => {
    const { isPending } = useHandover();
    listeners.armed[0]({ sessionId: 'a' });
    listeners.armed[0]({ sessionId: 'b' });

    expect(() => crossBridge(listeners.delivered[0]({ sessionId: 'a' }))).not.toThrow();
    expect(() => crossBridge(listeners.lost[0]({ sessionId: 'b', reason: 'delivery-failed' }))).not.toThrow();
    expect(isPending('a')).toBe(false);
    expect(isPending('b')).toBe(false);
  });
});

describe('handover:armed payload sent from the main process', () => {
  it('is a plain object an IPC send can clone', async () => {
    const { HandoverDelivery } = await import('../src/session/handover-delivery.js');
    const handover = new HandoverDelivery(
      new EventEmitter(),
      new EventEmitter() as any,
      async () => {},
      () => {},
      { floorMs: 1_000, ceilingMs: 5_000, silenceMs: 1_000 },
    );
    const sent: unknown[] = [];
    handover.on('handover-armed', (event) => sent.push(event));

    handover.arm('s1', 'note');

    expect(sent).toHaveLength(1);
    expect(structuredClone(sent[0])).toEqual({ sessionId: 's1' });
    handover.dispose();
  });
});
