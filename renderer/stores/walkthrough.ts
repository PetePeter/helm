import { defineStore } from 'pinia';
import { onScopeDispose, shallowReactive } from 'vue';
import type { Walkthrough } from '../../src/types/walkthrough.js';
import { walkthroughClient } from '../ipc/clients.js';

export const useWalkthroughStore = defineStore('walkthrough', () => {
  const bySession = shallowReactive(new Map<string, Walkthrough>());
  const pending = new Map<string, symbol>();

  function changed(record: Walkthrough) {
    if (record.status === 'ended' && bySession.get(record.sessionId)?.id !== record.id) return;
    pending.delete(record.sessionId);
    if (record.status === 'ended') bySession.delete(record.sessionId);
    else bySession.set(record.sessionId, record);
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
      if (current) bySession.set(sessionId, current);
      else bySession.delete(sessionId);
    } finally {
      if (pending.get(sessionId) === request) pending.delete(sessionId);
    }
  }

  const active = (sessionId: string) => bySession.get(sessionId) ?? null;
  const steps = (sessionId: string) => active(sessionId)?.steps ?? [];
  const currentStep = (sessionId: string) => steps(sessionId).at(-1) ?? null;
  return { bySession, load, active, steps, currentStep };
});
