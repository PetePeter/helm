import { defineStore } from 'pinia';
import { onScopeDispose, ref, shallowReactive } from 'vue';
import type { Walkthrough } from '../../src/types/walkthrough.js';
import { PANE_WALKTHROUGH } from '../dock-types.js';
import { walkthroughClient } from '../ipc/clients.js';

// Only the main window owns the dock. A live event supersedes the startup snapshot.
export function bindWalkthroughDock(store: { detachedOwner: string | null }, selected: () => string | null,
  activateDockPane: (id: typeof PANE_WALKTHROUGH) => void) {
  let receivedWindowChange = false;
  const unsubscribe = walkthroughClient.onWalkthroughWindowChanged(owner => {
    receivedWindowChange = true;
    const previous = store.detachedOwner;
    store.detachedOwner = owner;
    if (!owner && previous && previous === selected()) void activateDockPane(PANE_WALKTHROUGH);
  });
  void walkthroughClient.walkthroughWindow('state').then(owner => {
    if (!receivedWindowChange) store.detachedOwner = owner;
  });
  return unsubscribe;
}

export const useWalkthroughStore = defineStore('walkthrough', () => {
  const detachedOwner = ref<string | null>(null);
  const bySession = shallowReactive(new Map<string, Walkthrough>());
  const pending = new Map<string, symbol>();

  function setDisplayed(sessionId: string, current?: Walkthrough) {
    if (current) bySession.set(sessionId, current);
    else bySession.delete(sessionId);
  }

  function changed(record: Walkthrough) {
    if (record.status === 'ended' && bySession.get(record.sessionId)?.id !== record.id) return;
    pending.delete(record.sessionId);
    setDisplayed(record.sessionId, record);
  }
  onScopeDispose(walkthroughClient.onWalkthroughChanged(changed));

  async function load(sessionId: string) {
    // A live event or newer load supersedes an outstanding list request.
    const request = Symbol();
    pending.set(sessionId, request);
    try {
      const records = await walkthroughClient.walkthroughList(sessionId);
      if (pending.get(sessionId) !== request) return;
      const current = records.find(record => record.status !== 'ended');
      setDisplayed(sessionId, current ?? records[0]);
    } finally {
      if (pending.get(sessionId) === request) pending.delete(sessionId);
    }
  }

  const displayed = (sessionId: string) => bySession.get(sessionId) ?? null;
  const active = (sessionId: string) => {
    const record = displayed(sessionId);
    return record?.status === 'ended' ? null : record;
  };
  const steps = (sessionId: string) => displayed(sessionId)?.steps ?? [];
  const currentStep = (sessionId: string) => {
    const record = displayed(sessionId);
    return record?.steps.find(step => step.id === record.liveStepId) ?? record?.steps.at(-1) ?? null;
  };

  // Keep rapid key repeats relative to the latest request until main broadcasts its result.
  const seeking = shallowReactive(new Map<string, { stepId: string | null }>());
  function viewedStep(sessionId: string) {
    const record = displayed(sessionId);
    if (!record) return null;
    const request = seeking.get(record.id);
    const id = request ? request.stepId : record.userViewedStepId;
    return record.steps.find(step => step.id === id) ?? currentStep(sessionId);
  }

  async function seek(sessionId: string, stepId: string | null) {
    const record = displayed(sessionId);
    if (!record) return;
    const request = { stepId };
    seeking.set(record.id, request);
    try {
      await walkthroughClient.walkthroughSetViewedStep(sessionId, record.id, stepId);
    } catch (error) {
      console.error('Walkthrough seek failed', error);
    } finally {
      if (seeking.get(record.id) === request) seeking.delete(record.id);
    }
  }

  async function interject(sessionId: string, kind: 'pause' | 'resume') {
    const record = active(sessionId);
    if (!record) throw new Error('Walkthrough unavailable');
    await walkthroughClient.walkthroughInterject(sessionId, record.id, viewedStep(sessionId)?.id ?? null, kind, '');
  }

  return { detachedOwner, interject, bySession, load, active, displayed, steps, currentStep, viewedStep, seek };
});
