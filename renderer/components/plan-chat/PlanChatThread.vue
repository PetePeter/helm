<script setup lang="ts">
/** The conversation, oldest first. Stays at the newest message unless the user scrolled up to read. */
import { nextTick, onMounted, ref, watch } from 'vue';
import AppButton from '../common/AppButton.vue';
import PlanChatText from './PlanChatText.vue';
import { planPersonStyle } from '../../plans/plan-person-colors.js';
import { entryTime, factsAddedText, sessionEntryLabel, userEntryStatus } from '../../plans/plan-chat-text.js';
import { useNow } from '../../composables/useNow.js';
import type { PlanChatEntryView } from '../../../src/types/plan-chat.js';

const props = defineProps<{ entries: PlanChatEntryView[]; more: boolean; loadingOlder: boolean }>();
const emit = defineEmits<{ older: [] }>();
const now = useNow();
const thread = ref<HTMLElement | null>(null);
/** Closer to the end than this counts as reading along. */
const NEAR_END_PX = 60;

function toEnd(): void {
  thread.value?.scrollTo?.({ top: thread.value.scrollHeight });
}

// Runs before the new entries are drawn, so it still sees where the user was.
watch(() => props.entries, async (next, previous) => {
  const el = thread.value;
  if (!el) return;
  const fromEnd = el.scrollHeight - el.scrollTop;
  const readingAlong = fromEnd - el.clientHeight < NEAR_END_PX;
  const olderCameIn = previous.length > 0 && next.length > previous.length && next.at(-1)?.id === previous.at(-1)?.id;
  await nextTick();
  if (olderCameIn) el.scrollTop = el.scrollHeight - fromEnd;
  else if (readingAlong) toEnd();
});
onMounted(toEnd);
defineExpose({ toEnd });
</script>

<template>
  <div ref="thread" class="plan-chat-thread" aria-live="polite">
    <AppButton v-if="more" variant="secondary" size="sm" class="plan-chat-thread__older focusable" :disabled="loadingOlder" @click="emit('older')">{{ loadingOlder ? 'Loading…' : 'Show older messages' }}</AppButton>
    <template v-for="entry in entries" :key="entry.id">
      <article v-if="entry.from === 'user'" class="plan-chat-bubble plan-chat-bubble--user">
        <span class="plan-chat-bubble__label">
          <template v-if="entry.target.kind === 'session'">To <span class="plan-chat-person" :style="planPersonStyle(entry.target)">{{ entry.target.name }}</span></template>
          <template v-else>{{ entry.target.kind === 'question' ? 'Question' : 'To everyone' }}</template>
        </span>
        <PlanChatText :text="entry.text" />
        <span class="plan-chat-bubble__meta">{{ entryTime(entry.at, now) }} · <template v-for="status in [userEntryStatus(entry)]" :key="status.text">{{ status.text }}<template v-if="status.person">{{ ' ' }}<span class="plan-chat-person" :style="planPersonStyle(status.person)">{{ status.person.name }}</span></template></template></span>
      </article>
      <article v-else-if="entry.from === 'session'" class="plan-chat-bubble plan-chat-bubble--session" :style="planPersonStyle(entry.author)">
        <span class="plan-chat-bubble__label">{{ sessionEntryLabel(entry) }}</span>
        <PlanChatText :text="entry.text" />
        <span class="plan-chat-bubble__meta">{{ entryTime(entry.at, now) }}<template v-if="entry.factsAdded"> · {{ factsAddedText(entry.factsAdded) }}</template></span>
      </article>
      <p v-else-if="entry.from === 'fact'" class="plan-chat-line"><span class="plan-chat-person" :style="planPersonStyle(entry.author)">{{ entry.author.name }}</span> found a fact: <PlanChatText :text="entry.text" /></p>
      <p v-else-if="entry.from === 'helm'" class="plan-chat-line"><PlanChatText :text="entry.text" /></p>
    </template>
  </div>
</template>

<style scoped>
.plan-chat-thread { display: flex; min-height: 0; flex: 1; flex-direction: column; gap: var(--spacing-sm); overflow: auto; padding: var(--spacing-md); }
.plan-chat-thread__older { align-self: center; }
.plan-chat-person { color: var(--person); }
.plan-chat-bubble { display: flex; max-width: 76%; flex: none; flex-direction: column; box-sizing: border-box; padding: var(--spacing-sm) 12px; border: 1px solid var(--border); border-radius: 12px; color: var(--text-primary); font-size: var(--font-size-md); line-height: 1.4; }
.plan-chat-bubble--user { align-self: flex-end; border-color: color-mix(in srgb, var(--accent) 28%, var(--border)); border-bottom-right-radius: 3px; background: color-mix(in srgb, var(--accent) 12%, var(--bg-secondary)); }
.plan-chat-bubble--session { align-self: flex-start; border-color: color-mix(in srgb, var(--person) 45%, var(--bg-secondary)); border-bottom-left-radius: 3px; background: color-mix(in srgb, var(--person) 10%, var(--bg-primary)); }
.plan-chat-bubble__label { color: var(--accent); font-size: var(--font-size-sm); }
.plan-chat-bubble--session .plan-chat-bubble__label { color: var(--person); font-weight: 600; }
.plan-chat-bubble__meta { margin-top: var(--spacing-xs); color: var(--text-secondary); font-size: var(--font-size-xs); }
.plan-chat-line { max-width: 90%; flex: none; align-self: center; margin: 0; color: var(--text-secondary); font-size: var(--font-size-sm); text-align: center; }
</style>
