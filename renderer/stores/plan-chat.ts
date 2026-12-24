/**
 * What the user has set up in the plans' conversations: the badge picked per plan, text not sent yet, and which
 * tab a plan opens on. It outlives the view, so closing a plan loses nothing.
 */
import { defineStore } from 'pinia';
import { computed, reactive, ref } from 'vue';
import type { PlanChatTargetInput } from '../../src/types/plan-chat.js';

export type PlanEditorTab = 'details' | 'conversation';

const TARGETS_KEY = 'helm.planChat.targets';
const TAB_KEY = 'helm.planEditor.tab';
const EVERYONE: PlanChatTargetInput = { kind: 'everyone' };

function sameTarget(a: PlanChatTargetInput, b: PlanChatTargetInput): boolean {
  return a.kind === b.kind && (a.kind !== 'session' || a.sessionId === (b as { sessionId?: string }).sessionId);
}

function readTargets(): Map<string, PlanChatTargetInput> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(TARGETS_KEY) ?? '[]');
    if (!Array.isArray(saved)) return new Map();
    return new Map(saved.filter((entry): entry is [string, PlanChatTargetInput] => Array.isArray(entry)
      && typeof entry[0] === 'string'
      && (entry[1]?.kind === 'question' || (entry[1]?.kind === 'session' && typeof entry[1].sessionId === 'string'))));
  } catch { return new Map(); }
}

function save(key: string, value: string): void {
  // A full or blocked storage only costs the memory of a choice.
  try { localStorage.setItem(key, value); } catch { /* ignore */ }
}

function readTab(): PlanEditorTab {
  try { return localStorage.getItem(TAB_KEY) === 'conversation' ? 'conversation' : 'details'; } catch { return 'details'; }
}

export const usePlanChatStore = defineStore('plan-chat', () => {
  const targets = reactive(readTargets());
  const drafts = reactive(new Map<string, string>());
  /** The message a failed send was about, so that sending it again is a retry and not a second message. */
  const unsent = new Map<string, { requestId: string; target: PlanChatTargetInput; text: string }>();
  const rememberedTab = ref<PlanEditorTab>(readTab());
  /** Set while an editor is open that was asked for one tab; it leaves the user's own choice alone. */
  const openTab = ref<PlanEditorTab | null>(null);
  const tab = computed(() => openTab.value ?? rememberedTab.value);

  function targetFor(planId: string): PlanChatTargetInput {
    return targets.get(planId) ?? EVERYONE;
  }

  function setTarget(planId: string, target: PlanChatTargetInput): void {
    // Everyone is what a plan starts on, so it needs no entry and the list stays short.
    if (target.kind === 'everyone') targets.delete(planId);
    else targets.set(planId, target);
    save(TARGETS_KEY, JSON.stringify([...targets]));
  }

  function draftFor(planId: string): string {
    return drafts.get(planId) ?? '';
  }

  function setDraft(planId: string, text: string): void {
    if (text) drafts.set(planId, text);
    else drafts.delete(planId);
  }

  function requestIdFor(planId: string, target: PlanChatTargetInput, text: string): string {
    const last = unsent.get(planId);
    if (last && last.text === text && sameTarget(last.target, target)) return last.requestId;
    const requestId = crypto.randomUUID();
    unsent.set(planId, { requestId, target, text });
    return requestId;
  }

  function markSent(planId: string, requestId: string): void {
    if (unsent.get(planId)?.requestId === requestId) unsent.delete(planId);
  }

  function setTab(next: PlanEditorTab): void {
    openTab.value = null;
    rememberedTab.value = next;
    save(TAB_KEY, next);
  }

  /** The next plan opens on its conversation, whatever tab is remembered. */
  function openOnConversation(): void { openTab.value = 'conversation'; }
  function endOpenTab(): void { openTab.value = null; }

  return { tab, setTab, openOnConversation, endOpenTab, targetFor, setTarget, draftFor, setDraft, requestIdFor, markSent };
});
