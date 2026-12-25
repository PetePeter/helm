<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useChatStore, type ChatThreadMessage } from '../../stores/chat.js';
import { isNearThreadEnd } from '../../chat-view.js';
import ChatMessage from './ChatMessage.vue';

/** The message list and its scroll position. Apart from the composer, so a typed key leaves it alone. */
const props = defineProps<{ sessionId: string }>();
const chat = useChatStore();
const messages = computed(() => chat.messagesFor(props.sessionId));
const thread = ref<HTMLElement | null>(null);
defineExpose({ element: thread });

function retry(message: ChatThreadMessage): void {
  if (message.record.originId) void chat.retry(props.sessionId, message.record.originId);
}

/** The thread keeps showing the newest message until the user scrolls away from the end. */
let followingEnd = true;

function onThreadScroll(): void {
  // A hidden pane has no size, so its position says nothing about the user.
  if (thread.value?.clientHeight) followingEnd = isNearThreadEnd(thread.value);
}

function followEnd(): void {
  if (followingEnd) thread.value?.scrollTo({ top: thread.value.scrollHeight });
}

// Separate sources, compared by value: `messages` is a new array on every unrelated store update.
watch([
  () => props.sessionId,
  () => messages.value.at(-1)?.id,
  () => messages.value.length,
], async ([sessionId, lastId], [previousSessionId, previousLastId]) => {
  const ownNewMessage = lastId !== previousLastId && messages.value.at(-1)?.status === 'sending';
  if (sessionId !== previousSessionId || ownNewMessage) followingEnd = true;
  await nextTick();
  followEnd();
});

// Resizing (the composer grows, a hidden pane is shown again) moves the end without a scroll event.
const threadResize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(followEnd);
onMounted(() => {
  if (thread.value) threadResize?.observe(thread.value);
  followEnd();
});
onBeforeUnmount(() => threadResize?.disconnect());
</script>

<template>
  <div ref="thread" class="chat-pane__thread" aria-live="polite" @scroll.passive="onThreadScroll">
    <div v-if="chat.historyErrorFor(sessionId)" class="chat-pane__history-error" role="alert">
      Chat history could not be loaded: {{ chat.historyErrorFor(sessionId) }}
    </div>
    <div v-if="!messages.length" class="chat-pane__empty">No messages yet.</div>
    <ChatMessage
      v-for="message in messages"
      :key="message.id"
      :record="message.record"
      :status="message.status"
      :error="message.error"
      @retry="retry(message)"
    />
  </div>
</template>

<style scoped>
.chat-pane__thread { display: flex; min-width: 0; min-height: 0; flex-direction: column; gap: var(--spacing-sm); overflow: auto; padding: var(--spacing-md); }
.chat-pane__history-error { min-width: 0; padding: var(--spacing-sm) var(--spacing-md); color: var(--danger); background: var(--bg-secondary); border-radius: var(--radius-sm); overflow-wrap: anywhere; }
.chat-pane__empty { display: grid; min-width: 0; place-items: center; color: var(--text-dim); }

/* A dock split can be narrow even while the application viewport is wide. */
@container (max-width: 300px) {
  .chat-pane__thread { padding-inline: var(--spacing-sm); }
}
</style>
