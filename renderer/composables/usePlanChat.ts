/**
 * One plan's conversation and notebook for the view that shows it. Main owns both; this reads them again when
 * main says something moved, and drops every answer that belongs to a plan no longer shown.
 */
import { computed, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue';
import { chatClient } from '../ipc/clients.js';
import { usePlanChatStore } from '../stores/plan-chat.js';
import { refreshNow } from './useNow.js';
import type {
  PlanChatEntryView, PlanChatMember, PlanChatPlan, PlanChatTargetInput, PlanNotebookView,
} from '../../src/types/plan-chat.js';

const PAGE = 100;
/** The most one read may return. */
const PAGE_MAX = 200;

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

export function usePlanChat(planId: Ref<string>) {
  const store = usePlanChatStore();
  const plan = shallowRef<PlanChatPlan | null>(null);
  const members = shallowRef<PlanChatMember[]>([]);
  const entries = shallowRef<PlanChatEntryView[]>([]);
  const notebook = shallowRef<PlanNotebookView | null>(null);
  const more = ref(false);
  const readError = ref('');
  const notebookError = ref('');
  const sendError = ref('');
  const sending = ref(false);
  const loadingOlder = ref(false);

  /** Moves on with every plan shown; an answer from before is not ours any more. */
  let shown = 0;
  let reading = false;
  let readAgain = false;

  const target = computed<PlanChatTargetInput>(() => store.targetFor(planId.value));
  const draft = computed({
    get: () => store.draftFor(planId.value),
    set: (text: string) => { store.setDraft(planId.value, text); },
  });

  function setTarget(next: PlanChatTargetInput): void {
    store.setTarget(planId.value, next);
  }

  /** The newest page replaces what it covers; older pages the user opened stay in front of it. */
  function applyNewest(fresh: PlanChatEntryView[], freshMore: boolean): void {
    const start = fresh.length ? entries.value.findIndex((entry) => entry.id === fresh[0].id) : -1;
    if (start > 0) {
      entries.value = [...entries.value.slice(0, start), ...fresh];
      return;
    }
    entries.value = fresh;
    more.value = freshMore;
  }

  async function readConversation(id: string, ticket: number): Promise<void> {
    try {
      const limit = Math.min(PAGE_MAX, Math.max(PAGE, entries.value.length));
      const reply = await chatClient.planChatRead({ planId: id, limit });
      if (ticket !== shown) return;
      if (!reply.ok) throw new Error(reply.error);
      refreshNow();
      plan.value = reply.plan;
      members.value = reply.members;
      applyNewest(reply.entries, reply.more);
      readError.value = '';
      // The picked session left: the text the user typed stays, addressed to everyone, and is not sent.
      const picked = store.targetFor(id);
      if (picked.kind === 'session' && !reply.members.some((member) => member.sessionId === picked.sessionId)) {
        store.setTarget(id, { kind: 'everyone' });
      }
    } catch (error) {
      if (ticket === shown) readError.value = errorText(error);
    }
  }

  async function readNotebook(id: string, ticket: number): Promise<void> {
    try {
      const reply = await chatClient.planChatNotebook({ planId: id });
      if (ticket !== shown) return;
      if (!reply.ok) throw new Error(reply.error);
      refreshNow();
      notebook.value = reply;
      notebookError.value = '';
    } catch (error) {
      if (ticket === shown) notebookError.value = errorText(error);
    }
  }

  /** One read at a time: what moves meanwhile is picked up by one more, so answers never overtake each other. */
  async function refresh(): Promise<void> {
    if (reading) { readAgain = true; return; }
    reading = true;
    try {
      do {
        readAgain = false;
        const id = planId.value;
        const ticket = shown;
        await Promise.all([readConversation(id, ticket), readNotebook(id, ticket)]);
      } while (readAgain);
    } finally { reading = false; }
  }

  async function loadOlder(): Promise<void> {
    const first = entries.value[0];
    if (!first || !more.value || loadingOlder.value) return;
    const ticket = shown;
    loadingOlder.value = true;
    try {
      const reply = await chatClient.planChatRead({ planId: planId.value, before: first.id, limit: PAGE });
      // A refresh that dropped the older pages meanwhile makes this page the wrong one.
      if (ticket !== shown || entries.value[0]?.id !== first.id) return;
      if (!reply.ok) throw new Error(reply.error);
      entries.value = [...reply.entries, ...entries.value];
      more.value = reply.more;
    } catch (error) {
      if (ticket === shown) readError.value = errorText(error);
    } finally {
      if (ticket === shown) loadingOlder.value = false;
    }
  }

  /** True when the message is in the conversation. */
  async function send(): Promise<boolean> {
    const id = planId.value;
    const typed = draft.value;
    const text = typed.trim();
    if (!text || sending.value || !plan.value?.open) return false;
    const ticket = shown;
    const to = target.value;
    const requestId = store.requestIdFor(id, to, text);
    sending.value = true;
    sendError.value = '';
    try {
      // A plain copy: IPC cannot clone a reactive object.
      const reply = await chatClient.planChatSend({ requestId, planId: id, target: { ...to }, text });
      if (!reply.ok) throw new Error(reply.error);
      store.markSent(id, requestId);
      // Text typed while it was on its way is the next message.
      if (store.draftFor(id) === typed) store.setDraft(id, '');
      if (ticket === shown) void refresh();
      return true;
    } catch (error) {
      if (ticket === shown) sendError.value = errorText(error);
      return false;
    } finally {
      if (ticket === shown) sending.value = false;
    }
  }

  watch(planId, () => {
    shown++;
    plan.value = null;
    members.value = [];
    entries.value = [];
    notebook.value = null;
    more.value = false;
    readError.value = '';
    notebookError.value = '';
    sendError.value = '';
    sending.value = false;
    loadingOlder.value = false;
    void refresh();
  }, { immediate: true });

  const stopListening = chatClient.onPlanChatChanged((change) => {
    if (change.planId === planId.value) void refresh();
  });
  onScopeDispose(() => {
    shown++;
    readAgain = false;
    stopListening();
  });

  return {
    plan, members, entries, more, notebook, readError, notebookError, sendError, sending, loadingOlder,
    target, draft, setTarget, refresh, loadOlder, send,
  };
}
