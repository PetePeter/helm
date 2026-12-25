<script setup lang="ts">
import type { ChatRecordInput } from '../../../src/mobile/mobile-envelope.js';
import type { ChatSendStatus } from '../../stores/chat.js';
import { chatOriginLabel, formatChatFileSize, splitChatLinks } from '../../chat-view.js';
import { artifactsClient, systemClient } from '../../ipc/clients.js';

/**
 * One chat message. It takes the record and state apart, not the store's message
 * object: that object is new on every store update, and would render every message again.
 */
const props = defineProps<{ record: ChatRecordInput; status?: ChatSendStatus; error?: string }>();
const emit = defineEmits<{ retry: [] }>();

function time(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function openExternal(url: string): void {
  void systemClient.systemOpenExternalUrl(url);
}

function openAttachment(): void {
  const { artifactId, attachmentId } = props.record;
  if (artifactId && attachmentId) void artifactsClient.artifactOpenAttachment(artifactId, attachmentId);
}

function saveAttachment(): void {
  const { artifactId, attachmentId } = props.record;
  if (artifactId && attachmentId) void artifactsClient.artifactSaveAttachment(artifactId, attachmentId);
}
</script>

<template>
  <article
    class="chat-pane__message"
    :class="{ 'chat-pane__message--user': chatOriginLabel(record), 'chat-pane__message--failed': status === 'failed' }"
  >
    <span v-if="chatOriginLabel(record)" class="chat-pane__origin" :class="{ 'chat-pane__origin--broadcast': record.broadcast }">{{ chatOriginLabel(record) }}</span>
    <p class="chat-pane__text">
      <template v-for="(segment, index) in splitChatLinks(record.text)" :key="index">
        <a v-if="segment.href" :href="segment.href" @click.prevent="openExternal(segment.href)">{{ segment.text }}</a>
        <template v-else>{{ segment.text }}</template>
      </template>
    </p>
    <button
      v-if="record.filePath || record.filename"
      class="chat-pane__file focusable"
      type="button"
      :disabled="!record.artifactId || !record.attachmentId"
      @click="openAttachment"
    >
      <span class="chat-pane__file-icon">{{ record.mimeType?.startsWith('image/') ? '▧' : '▤' }}</span>
      <span class="chat-pane__file-copy">
        <strong>{{ record.filename || record.filePath?.split(/[\\/]/).at(-1) }}</strong>
        <small>{{ formatChatFileSize(record.sizeBytes) || record.mimeType || 'Attachment' }}</small>
      </span>
      <span v-if="record.artifactId && record.attachmentId" class="chat-pane__file-save" @click.stop="saveAttachment">Save</span>
    </button>
    <footer class="chat-pane__message-meta">
      <time :datetime="new Date(record.at).toISOString()">{{ time(record.at) }}</time>
      <span v-if="status === 'sending'">Sending…</span>
      <span v-else-if="status === 'sent'">Sent</span>
      <button v-else-if="status === 'failed'" type="button" @click="emit('retry')">Failed · retry</button>
    </footer>
    <span v-if="error" class="chat-pane__error">{{ error }}</span>
  </article>
</template>

<style scoped>
.chat-pane__message { min-width: 0; font-size: var(--font-size-md); max-width: min(76%, 860px); box-sizing: border-box; padding: var(--spacing-sm) var(--spacing-md); overflow-wrap: anywhere; line-height: 1.4; white-space: pre-wrap; background: var(--bg-secondary); border: 1px solid var(--border); border-radius: 12px; border-bottom-left-radius: 3px; }
.chat-pane__message--user { align-self: flex-end; background: color-mix(in srgb, var(--accent) 12%, var(--bg-secondary)); border-color: color-mix(in srgb, var(--accent) 28%, var(--border)); border-bottom-right-radius: 3px; border-bottom-left-radius: 12px; }
.chat-pane__message--failed { border-color: var(--danger); }
.chat-pane__origin { color: var(--text-dim); font-size: 10px; }
.chat-pane__origin--broadcast { display: inline-block; margin-bottom: var(--spacing-xs); padding: 1px 6px; color: var(--accent); background: var(--accent-tint); border: 1px solid var(--accent); border-radius: var(--radius-sm); }
.chat-pane__text { min-width: 0; max-width: 100%; margin: 0; overflow-wrap: anywhere; }
.chat-pane__text a { color: var(--accent); text-decoration: underline; }
.chat-pane__message-meta { display: flex; min-width: 0; max-width: 100%; flex-wrap: wrap; justify-content: flex-end; gap: var(--spacing-xs); margin-top: 4px; color: var(--text-dim); font-size: 10px; }
.chat-pane__message-meta button { padding: 0; color: var(--danger); background: none; border: 0; cursor: pointer; }
.chat-pane__error { display: block; margin-top: 4px; color: var(--danger); font-size: 11px; }
.chat-pane__file { display: flex; min-width: 0; max-width: 100%; box-sizing: border-box; align-items: center; gap: var(--spacing-sm); width: min(100%, 330px); margin-top: var(--spacing-sm); padding: var(--spacing-sm); color: inherit; text-align: left; background: var(--bg-primary); border: 1px solid var(--border); border-radius: var(--radius-sm); cursor: pointer; }
.chat-pane__file:disabled { opacity: 1; cursor: default; }
.chat-pane__file-icon { font-size: 18px; }
.chat-pane__file-copy { display: grid; min-width: 0; flex: 1; gap: 2px; }
.chat-pane__file-copy strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chat-pane__file-copy small { color: var(--text-dim); }
.chat-pane__file-save { color: var(--accent); }

@media (max-width: 680px) {
  .chat-pane__message { max-width: 92%; }
}
</style>
