import { defineStore } from 'pinia';
import { onScopeDispose, shallowReactive } from 'vue';
import type { CaseMode, InterjectionKind, Walkthrough } from '../../src/types/walkthrough.js';
import { walkthroughClient } from '../ipc/clients.js';

export const useWalkthroughStore = defineStore('walkthrough', () => {
  const bySession = shallowReactive(new Map<string, Walkthrough>());
  const pending = new Map<string, symbol>();
  const drafts = shallowReactive(new Map<string, string>());

  function setDisplayed(sessionId: string, current?: Walkthrough) {
    if (!current || current.status === 'ended' || current.id !== bySession.get(sessionId)?.id) drafts.delete(sessionId);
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

  async function interject(sessionId: string, kind: InterjectionKind, text: string, mode?: CaseMode) {
    const record = active(sessionId);
    if (!record) throw new Error('Walkthrough unavailable');
    await walkthroughClient.walkthroughInterject(sessionId, record.id, viewedStep(sessionId)?.id ?? null, kind, text, ...(mode ? [mode] as const : []));
    if ((kind === 'comment' || kind === 'case') && active(sessionId)?.id === record.id && drafts.get(sessionId) === text) {
      drafts.delete(sessionId);
    }
  }

  return { interject, drafts, bySession, load, active, displayed, steps, currentStep, viewedStep, seek };
});
