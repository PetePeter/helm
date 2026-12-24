<script setup lang="ts">
/** Talk to a plan: who is on it, the conversation, and its notebook (docs/plan-chat.md). */
import { computed, inject, nextTick, onBeforeUnmount, ref, toRef, watch } from 'vue';
import AppButton from '../common/AppButton.vue';
import EmptyState from '../common/EmptyState.vue';
import HuddleReason from '../common/HuddleReason.vue';
import TerminalPane from '../dock/TerminalPane.vue';
import PillTabs from '../settings/primitives/PillTabs.vue';
import PlanChatComposer from './PlanChatComposer.vue';
import PlanChatMembers, { type MemberAction } from './PlanChatMembers.vue';
import PlanChatThread from './PlanChatThread.vue';
import PlanNotebook from './PlanNotebook.vue';
import { usePlanChat } from '../../composables/usePlanChat.js';
import { huddleText, nameBesideTitle, type PlanClaims } from '../../plans/plan-team.js';
import { state } from '../../state.js';
import { HELM_PANE_CONTEXT } from '../../dock-pane-context.js';
import { getFactoryNavigator } from '../../factory/factory-navigator.js';
import { useFlashAttention } from '../../composables/useFlashAttention.js';
import { useChatStore } from '../../stores/chat.js';
import { hideItemEditor } from '../../stores/item-editor-registry.js';
import { useLlmNotificationsStore } from '../../stores/llmNotifications.js';
import { closeConfirm, contextMenu, formModal, showSessionMenu } from '../../stores/modal-bridge.js';
import { getTerminalManager } from '../../runtime/terminal-provider.js';

/** `claims`: who is on the plan and who asked for its huddle, kept current by the plan editor. */
const props = withDefaults(defineProps<{ planId: string; claims?: PlanClaims }>(), { claims: () => ({}) });
const chat = usePlanChat(toRef(props, 'planId'));
const { plan, members, entries, more, notebook, readError, notebookError, sendError, sending, loadingOlder, target, draft } = chat;
const thread = ref<InstanceType<typeof PlanChatThread> | null>(null);
const composer = ref<InstanceType<typeof PlanChatComposer> | null>(null);
const terminal = ref<InstanceType<typeof TerminalPane> | null>(null);
const main = ref<HTMLElement | null>(null);

const TABS = [{ id: 'chat', label: 'Chat' }, { id: 'terminal', label: 'Terminal' }] as const;
/** Starts on Chat: showing a terminal resizes it, which only a look at it should do. */
const tab = ref<string>('chat');
/** Only the main window holds terminals; the planner's own window has none to show. */
const hasTerminals = getTerminalManager() !== null;

const pickedSession = computed(() => target.value.kind === 'session' ? target.value.sessionId : null);
/** Apart from the recipient: a session that leaves the plan but still runs keeps its terminal here until the user looks away. */
const shownTerminal = ref<string | null>(null);
watch([pickedSession, tab, () => props.planId, () => terminal.value?.missing === true], ([picked, view, planId, missing], [, , previousPlan]) => {
  if (picked || view !== 'terminal' || planId !== previousPlan || missing) shownTerminal.value = picked;
}, { immediate: true });
const shownMembers = computed(() => members.value.map((member) => ({ ...member, name: nameBesideTitle(member.name, plan.value?.title ?? '') })));
const teamText = computed(() => {
  const count = members.value.length;
  if (count === 0) return 'Nobody on it';
  return huddleText(props.claims, state.sessions) ?? (count === 1 ? '1 session' : `${count} sessions`);
});

const paneContext = inject(HELM_PANE_CONTEXT, null);
const chatStore = useChatStore();
const notifications = useLlmNotificationsStore();
const flashAttention = useFlashAttention();

// What is on screen here is read, in every worker's count; their other messages are not.
watch(() => tab.value === 'chat' ? props.planId : null, (planId) => chatStore.setViewedPlan(planId), { immediate: true });
onBeforeUnmount(() => chatStore.setViewedPlan(null));

function actOnMember(action: MemberAction, sessionId: string): void {
  switch (action) {
    case 'terminal':
      tab.value = 'terminal';
      return;
    case 'chat':
      hideItemEditor();
      void getFactoryNavigator()?.openSession(sessionId, 'chat');
      return;
    case 'artifacts':
      hideItemEditor();
      paneContext?.showArtifactsForSession(sessionId);
      return;
    case 'cancelSchedule':
      void paneContext?.sidebar?.onCancelSchedule(sessionId);
      return;
    case 'close':
      paneContext?.sidebar?.onRequestClose(sessionId, members.value.find((member) => member.sessionId === sessionId)?.name ?? sessionId);
  }
}

function pickMember(sessionId: string): void {
  flashAttention.clear(sessionId);
  chat.setTarget({ kind: 'session', sessionId });
  if (tab.value === 'terminal') terminal.value?.focus();
  else composer.value?.focus();
}

function focusTab(): void {
  main.value?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
}

// A worker's menu and dialogs give the focus to nobody when they go, and then Esc would not close the plan editor.
watch(() => contextMenu.visible || closeConfirm.visible || formModal.visible, async (open) => {
  if (open) return;
  await nextTick();
  if (document.activeElement === document.body) focusTab();
}, { flush: 'post' });

/** Gamepad B inside the terminal steps out of it. False when the focus is elsewhere. */
function leaveTerminal(): boolean {
  if (tab.value !== 'terminal' || !main.value?.querySelector('.terminal-container')?.contains(document.activeElement)) return false;
  focusTab();
  return true;
}
defineExpose({ leaveTerminal });

async function send(): Promise<void> {
  // The user wants to see the own message, wherever the thread was scrolled to.
  if (await chat.send()) {
    await nextTick();
    thread.value?.toEnd();
  }
}
</script>

<template>
  <section class="plan-conversation" aria-label="Plan conversation">
    <EmptyState v-if="!plan && !readError" title="Loading the conversation…" loading />
    <EmptyState v-else-if="!plan" title="The conversation could not be loaded" :hint="readError">
      <template #action><AppButton variant="secondary" size="sm" class="focusable" @click="chat.refresh()">Try again</AppButton></template>
    </EmptyState>
    <template v-else>
      <header class="plan-conversation__head">
        <strong class="plan-conversation__title">{{ plan.title }}</strong>
        <span class="plan-conversation__team">{{ teamText }} · {{ plan.status }}</span>
        <HuddleReason :plan="claims" class="plan-conversation__reason" />
      </header>
      <div class="plan-conversation__columns">
        <div class="plan-conversation__column plan-conversation__column--members">
          <h3 class="plan-conversation__bar">On this plan</h3>
          <PlanChatMembers
            :members="shownMembers"
            :open="plan.open"
            :selected-id="pickedSession"
            :local="hasTerminals"
            @pick="pickMember"
            @act="actOnMember"
            @menu="showSessionMenu"
            @dismiss="notifications.dismiss"
            @dismiss-all="notifications.dismissSession"
          />
        </div>
        <div ref="main" class="plan-conversation__column plan-conversation__column--main">
          <div class="plan-conversation__bar plan-conversation__bar--tabs"><PillTabs v-model="tab" :tabs="TABS" /></div>
          <p v-if="readError" class="plan-conversation__error" role="alert">Not up to date: {{ readError }}</p>
          <template v-if="tab === 'terminal'">
            <EmptyState v-if="!hasTerminals" class="plan-conversation__empty" title="No terminals in this window" hint="Open this plan in the main window to see the terminal." />
            <EmptyState v-else-if="!shownTerminal" class="plan-conversation__empty" title="Nobody picked" hint="Pick a session to see its terminal." />
            <!-- Its keys are the session's: none may reach the plan editor around it. -->
            <TerminalPane v-else ref="terminal" :session-id="shownTerminal" @keydown.stop />
          </template>
          <template v-else>
            <EmptyState v-if="!entries.length" class="plan-conversation__empty" title="No messages yet" :hint="plan.open ? 'Write to everyone, ask a question, or pick one session.' : undefined" />
            <PlanChatThread v-else ref="thread" :entries="entries" :more="more" :loading-older="loadingOlder" @older="chat.loadOlder()" />
            <PlanChatComposer
              v-if="plan.open"
              ref="composer"
              v-model:draft="draft"
              :members="shownMembers"
              :target="target"
              :sending="sending"
              :error="sendError"
              @target="chat.setTarget"
              @send="send"
            />
            <p v-else class="plan-conversation__closed">This plan is closed, so nobody would read a new message.</p>
          </template>
        </div>
        <div class="plan-conversation__column plan-conversation__column--notebook">
          <h3 class="plan-conversation__bar">Notebook</h3>
          <p v-if="notebookError" class="plan-conversation__error" role="alert">The notebook could not be read: {{ notebookError }}</p>
          <PlanNotebook v-if="notebook" :notebook="notebook" />
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.plan-conversation { display: flex; min-width: 0; min-height: 0; flex: 1; flex-direction: column; overflow: hidden; container-type: inline-size; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg-primary); color: var(--text-primary); font-size: var(--font-size-sm); }
.plan-conversation > .empty-state { flex: 1; }
.plan-conversation__head { display: flex; min-width: 0; flex: none; align-items: baseline; gap: var(--spacing-md); padding: 10px var(--spacing-md); border-bottom: 1px solid var(--border); background: var(--bg-secondary); }
.plan-conversation__title { overflow: hidden; font-size: var(--font-size-md); text-overflow: ellipsis; white-space: nowrap; }
.plan-conversation__team { flex: none; color: var(--text-secondary); }
.plan-conversation__reason { flex: 0 1 auto; margin-left: auto; }
.plan-conversation__columns { display: grid; min-height: 0; flex: 1; grid-template-columns: minmax(150px, 18fr) minmax(0, 49fr) minmax(200px, 33fr); }
.plan-conversation__column { display: flex; min-width: 0; min-height: 0; flex-direction: column; border-right: 1px solid var(--border); }
.plan-conversation__column--notebook { border-right: 0; }
.plan-conversation__bar { flex: none; margin: 0; padding: var(--spacing-sm) var(--spacing-md); border-bottom: 1px solid var(--border); background: var(--bg-secondary); color: var(--text-secondary); font-size: var(--font-size-sm); font-weight: 400; }
.plan-conversation__bar--tabs { padding-block: 3px; }
.plan-conversation__empty { flex: 1; }
.plan-conversation__error { flex: none; margin: 0; padding: var(--spacing-sm) var(--spacing-md); color: var(--danger); }
.plan-conversation__closed { flex: none; margin: 0; padding: var(--spacing-sm) var(--spacing-md); border-top: 1px solid var(--border); color: var(--text-secondary); }

/* The pop-out planner can be narrow: people become a row on top, the notebook goes below. */
@container (max-width: 680px) {
  .plan-conversation__columns { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr) minmax(0, 30%); }
  .plan-conversation__column { border-right: 0; border-bottom: 1px solid var(--border); }
  .plan-conversation__column--members :deep(.plan-chat-members) { flex-direction: row; }
  .plan-conversation__column--members :deep(.plan-chat-member-box) { width: 170px; }
}
</style>
