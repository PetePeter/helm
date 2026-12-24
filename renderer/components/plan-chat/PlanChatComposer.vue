<script setup lang="ts">
/** The badges that say who a message is for, and the message box. */
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import AppButton from '../common/AppButton.vue';
import { planPersonStyle } from '../../plans/plan-person-colors.js';
import { composerPlaceholder } from '../../plans/plan-chat-text.js';
import { PLAN_CHAT_TEXT_MAX, type PlanChatMember, type PlanChatTargetInput } from '../../../src/types/plan-chat.js';

const props = defineProps<{ members: PlanChatMember[]; target: PlanChatTargetInput; sending: boolean; error: string }>();
const draft = defineModel<string>('draft', { required: true });
const emit = defineEmits<{ target: [target: PlanChatTargetInput]; send: [] }>();

const input = ref<HTMLTextAreaElement | null>(null);
const placeholder = computed(() => composerPlaceholder(props.target, props.members));
const tooLong = computed(() => draft.value.trim().length - PLAN_CHAT_TEXT_MAX);
const canSend = computed(() => !props.sending && draft.value.trim().length > 0 && tooLong.value <= 0);
const pickedSession = computed(() => props.target.kind === 'session' ? props.target.sessionId : null);
const pickedMember = computed(() => props.members.find((member) => member.sessionId === pickedSession.value));

function send(): void {
  if (canSend.value) emit('send');
}

function pick(target: PlanChatTargetInput): void {
  emit('target', target);
  input.value?.focus();
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
  // The plan editor around it saves and closes on the same keys.
  event.preventDefault();
  event.stopPropagation();
  send();
}

function resize(): void {
  const el = input.value;
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.max(40, Math.min(el.scrollHeight + 2, 160))}px`;
}

watch(draft, () => { void nextTick(resize); });
onMounted(() => { resize(); input.value?.focus(); });
defineExpose({ focus: () => input.value?.focus() });
</script>

<template>
  <form class="plan-chat-composer" @submit.prevent="send">
    <div class="plan-chat-composer__badges" role="group" aria-label="Send to">
      <button type="button" class="plan-chat-badge focusable" :class="{ 'plan-chat-badge--on': target.kind === 'everyone' }" :aria-pressed="target.kind === 'everyone'" @click="pick({ kind: 'everyone' })">Everyone</button>
      <button type="button" class="plan-chat-badge focusable" :class="{ 'plan-chat-badge--on': target.kind === 'question' }" :aria-pressed="target.kind === 'question'" @click="pick({ kind: 'question' })">Question</button>
      <button
        v-for="member in members"
        :key="member.sessionId"
        type="button"
        class="plan-chat-badge plan-chat-badge--person focusable"
        :class="{ 'plan-chat-badge--on': member.sessionId === pickedSession }"
        :style="planPersonStyle(member)"
        :aria-pressed="member.sessionId === pickedSession"
        @click="pick({ kind: 'session', sessionId: member.sessionId })"
      >{{ member.name }}</button>
    </div>
    <!-- A draft hides the placeholder, so who gets it stands here, also when the picked session leaves. -->
    <p class="plan-chat-composer__target" aria-live="polite">
      <template v-if="pickedMember">To <span class="plan-chat-person" :style="planPersonStyle(pickedMember)">{{ pickedMember.name }}</span></template>
      <template v-else>{{ target.kind === 'question' ? 'Question' : 'To everyone' }}</template>
    </p>
    <div class="plan-chat-composer__row">
      <textarea
        ref="input"
        v-model="draft"
        class="plan-chat-composer__input focusable"
        rows="1"
        :placeholder="placeholder"
        :aria-label="placeholder"
        title="Enter a new line · Ctrl+Enter to send"
        @keydown="onKeydown"
      />
      <AppButton variant="primary" size="sm" class="focusable" type="submit" :disabled="!canSend">{{ sending ? 'Sending…' : 'Send' }}</AppButton>
    </div>
    <p v-if="tooLong > 0" class="plan-chat-composer__error" role="alert">{{ tooLong.toLocaleString() }} characters too long.</p>
    <p v-else-if="error" class="plan-chat-composer__error" role="alert">Not sent: {{ error }}</p>
  </form>
</template>

<style scoped>
.plan-chat-composer { display: flex; flex: none; flex-direction: column; gap: var(--spacing-sm); padding: var(--spacing-sm); border-top: 1px solid var(--border); }
.plan-chat-composer__badges { display: flex; max-height: 84px; flex-wrap: wrap; gap: var(--spacing-sm); overflow: auto; }
.plan-chat-badge { max-width: 200px; overflow: hidden; padding: 3px 10px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: transparent; color: var(--text-primary); font: inherit; font-size: var(--font-size-sm); text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
.plan-chat-badge:hover { background: var(--bg-hover); }
.plan-chat-badge:focus-visible { outline: 2px solid var(--text-primary); outline-offset: -2px; }
.plan-chat-badge--person { border-color: color-mix(in srgb, var(--person) 55%, var(--bg-secondary)); color: var(--person); }
.plan-chat-badge--on, .plan-chat-badge--on:hover { border-color: var(--accent); background: var(--accent); color: var(--accent-contrast); }
.plan-chat-badge--person.plan-chat-badge--on { border-color: var(--person); background: var(--person); color: var(--bg-primary); }
.plan-chat-composer__target { margin: 0; overflow: hidden; color: var(--text-secondary); font-size: var(--font-size-sm); text-overflow: ellipsis; white-space: nowrap; }
.plan-chat-person { color: var(--person); }
.plan-chat-composer__row { display: flex; align-items: flex-end; gap: var(--spacing-sm); }
.plan-chat-composer__row .app-button { min-height: 40px; }
.plan-chat-composer__input { min-width: 0; min-height: 40px; max-height: 160px; flex: 1; box-sizing: border-box; padding: var(--spacing-sm) 12px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg-secondary); color: var(--text-primary); font: inherit; font-size: var(--font-size-md); resize: none; }
.plan-chat-composer__input:focus { border-color: var(--accent); outline: none; }
.plan-chat-composer__error { margin: 0; color: var(--danger); font-size: var(--font-size-sm); }
</style>
