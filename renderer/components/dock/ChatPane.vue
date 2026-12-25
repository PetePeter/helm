<script setup lang="ts">
import AppButton from '../common/AppButton.vue';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { contextLevel, resolveContextLimits } from '../../../src/session/context-limits.js';
import { useAppStore } from '../../stores/app.js';
import { memberContextLimits } from '../../factory/member-context-limits.js';
import { useChatStore, type ChatThreadMessage } from '../../stores/chat.js';
import { getActivityColor } from '../../state-colors.js';
import { getCliDisplayName, resolveCliTypeRecord } from '../../utils.js';
import { formatSessionContextUsage, sessionContextUsageTitle } from '../../session-context-usage.js';
import ContextSparkline from '../sidebar/ContextSparkline.vue';
import { chatOriginLabel, chatScrollTarget, formatChatFileSize, isNearThreadEnd, splitChatLinks } from '../../chat-view.js';
import { registerKeyHandler } from '../../keyboard/router.js';
import { PANE_CHAT } from '../../dock-types.js';
import { artifactsClient, dialogClient, systemClient } from '../../ipc/clients.js';
import { showChatContextMenu } from '../../stores/modal-bridge.js';
import { useChatPasteUpload } from '../../composables/useChatPasteUpload.js';
import { useComposerDiagnostics } from '../../composables/useComposerDiagnostics.js';
import type { Session } from '../../state.js';

const props = defineProps<{ paneActive?: boolean }>();
const appStore = useAppStore();
const chat = useChatStore();
const pasteUpload = useChatPasteUpload(chat.setAttachment);
const sessionIds = computed(() => appStore.state.sessions
  .filter(session => !session.subagentOf)
  .map(session => session.id));
const selectedSession = computed(() => appStore.state.sessions.find(session =>
  session.id === appStore.state.activeSessionId && !session.subagentOf,
));
const messages = computed(() => selectedSession.value ? chat.messagesFor(selectedSession.value.id) : []);
const thread = ref<HTMLElement | null>(null);
const composerInput = ref<HTMLTextAreaElement | null>(null);
const logComposerDiagnostics = useComposerDiagnostics('chat', composerInput, () => selectedSession.value?.id ?? null);

const draft = computed({
  get: () => selectedSession.value ? chat.draftFor(selectedSession.value.id) : '',
  set: value => { if (selectedSession.value) chat.setDraft(selectedSession.value.id, value); },
});
const attachment = computed(() => selectedSession.value ? chat.attachmentFor(selectedSession.value.id) : null);
const attachmentDetails = computed(() => selectedSession.value ? chat.attachmentDetailsFor(selectedSession.value.id) : null);
const selectedUsage = computed(() => selectedSession.value?.contextUsage);
const selectedContextLimits = computed(() => selectedSession.value
  ? resolveContextLimits(resolveCliTypeRecord(selectedSession.value.cliType), selectedUsage.value?.window, memberContextLimits(selectedSession.value.id, selectedSession.value.cliType))
  : undefined);
const selectedContextLevel = computed(() => selectedUsage.value
  ? contextLevel(selectedUsage.value.tokens, selectedContextLimits.value)
  : 'ok');
const contextLabel = computed(() => formatSessionContextUsage(selectedUsage.value));
const contextTitle = computed(() => {
  const usage = selectedUsage.value;
  if (!usage) return undefined;
  const title = sessionContextUsageTitle(usage);
  const limits = selectedContextLimits.value;
  return limits && title
    ? `${title} · amber ${limits.amber.toLocaleString()} · red ${limits.red.toLocaleString()}`
    : title;
});
const canSend = computed(() => Boolean(selectedSession.value
  && !selectedSession.value.frozen
  && !pasteUpload.isUploading(selectedSession.value.id)
  && (draft.value.trim() || attachment.value)));

function activity(sessionId: string): string {
  return appStore.state.sessionActivityLevels.get(sessionId) ?? 'idle';
}

function sessionState(session: Session): string {
  return appStore.state.sessionStates.get(session.id) ?? session.state ?? 'idle';
}

function time(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function send(): void {
  if (selectedSession.value && canSend.value) void chat.send(selectedSession.value.id);
}

function onComposerPaste(event: ClipboardEvent): void {
  void pasteUpload.onPaste(selectedSession.value?.id, event);
}

function onComposerKey(event: KeyboardEvent): void {
  if (event.key !== 'Enter' || !event.ctrlKey) return;
  event.preventDefault();
  send();
}

function resizeComposer(): void {
  const input = composerInput.value;
  if (!input) return;
  input.style.height = 'auto';
  const maximum = Math.max(40, window.innerHeight * 0.3);
  const contentHeight = input.scrollHeight;
  input.style.height = `${Math.max(40, Math.min(contentHeight, maximum))}px`;
  input.style.overflowY = contentHeight > maximum ? 'auto' : 'hidden';
}

function openContextMenu(
  event: MouseEvent,
  selectedText: string,
  selectionStart: number,
  selectionEnd: number,
): void {
  const session = selectedSession.value;
  if (!session) return;
  event.preventDefault();
  showChatContextMenu(
    session.id,
    selectedText,
    { x: event.clientX, y: event.clientY },
    text => {
      if (selectedSession.value?.id !== session.id) return;
      const value = draft.value;
      const start = Math.max(0, Math.min(selectionStart, value.length));
      const end = Math.max(start, Math.min(selectionEnd, value.length));
      draft.value = `${value.slice(0, start)}${text}${value.slice(end)}`;
      const caret = start + text.length;
      void nextTick(() => {
        if (!composerInput.value) return;
        composerInput.value.focus();
        composerInput.value.setSelectionRange(caret, caret);
        resizeComposer();
      });
    },
  );
}

function onComposerContextMenu(event: MouseEvent): void {
  const input = event.currentTarget as HTMLTextAreaElement;
  const start = input.selectionStart;
  const end = input.selectionEnd;
  openContextMenu(event, input.value.slice(start, end), start, end);
}

function onThreadContextMenu(event: MouseEvent): void {
  const input = composerInput.value;
  const insertionPoint = input?.value.length ?? draft.value.length;
  const selection = window.getSelection();
  const selectedText = selection?.toString()
    || (selection?.rangeCount ? selection.getRangeAt(0).toString() : '');
  openContextMenu(event, selectedText, insertionPoint, insertionPoint);
}

async function pickAttachment(): Promise<void> {
  const path = await dialogClient.dialogShowOpenFile?.([{ name: 'All Files', extensions: ['*'] }]);
  if (path && selectedSession.value) chat.setAttachment(selectedSession.value.id, path);
}

function openExternal(url: string): void {
  void systemClient.systemOpenExternalUrl(url);
}

function openAttachment(message: ChatThreadMessage): void {
  const { artifactId, attachmentId } = message.record;
  if (artifactId && attachmentId) void artifactsClient.artifactOpenAttachment(artifactId, attachmentId);
}

function saveAttachment(message: ChatThreadMessage): void {
  const { artifactId, attachmentId } = message.record;
  if (artifactId && attachmentId) void artifactsClient.artifactSaveAttachment(artifactId, attachmentId);
}

function retry(message: ChatThreadMessage): void {
  if (selectedSession.value && message.record.originId) {
    void chat.retry(selectedSession.value.id, message.record.originId);
  }
}

watch(sessionIds, ids => {
  void chat.loadSessions(ids);
});

// Scroll keys for the thread. Pane scope, so they apply only while Chat is focused.
const unregisterScrollKeys = registerKeyHandler({
  id: 'chat-thread-scroll',
  scope: 'pane',
  allowInEditable: true,
  claims: (ctx) => ctx.isFocused(PANE_CHAT),
  handle: (ctx) => {
    const el = thread.value;
    if (!el) return false;
    const top = chatScrollTarget(ctx.event, ctx.event.target === composerInput.value, el);
    if (top === null) return false;
    el.scrollTo({ top });
    return true;
  },
});

onMounted(() => {
  void chat.start(sessionIds.value);
  window.addEventListener('resize', resizeComposer);
  void nextTick(resizeComposer);
});
onBeforeUnmount(() => {
  unregisterScrollKeys();
  chat.setViewedSession(null);
  chat.stop();
  window.removeEventListener('resize', resizeComposer);
});
watch(draft, () => { void nextTick(resizeComposer); });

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
  () => selectedSession.value?.id,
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
watch(thread, el => {
  threadResize?.disconnect();
  if (!el) return;
  threadResize?.observe(el);
  followingEnd = true;
  followEnd();
});
onBeforeUnmount(() => threadResize?.disconnect());

watch(() => [props.paneActive, selectedSession.value?.id] as const, ([active, sessionId]) => {
  chat.setViewedSession(active ? sessionId ?? null : null);
}, { immediate: true });
watch(() => appStore.state.activeSessionId, async (sessionId, previousSessionId) => {
  const shouldLog = props.paneActive;
  if (shouldLog) {
    logComposerDiagnostics('session-change-before-refocus', {
      previousSessionId: previousSessionId ?? null,
      nextSessionId: sessionId ?? null,
    });
  }
  await nextTick();
  if (!props.paneActive) {
    if (shouldLog) logComposerDiagnostics('session-change-refocus-skipped', { reason: 'pane-inactive' });
    return;
  }
  if (!composerInput.value) {
    if (shouldLog) logComposerDiagnostics('session-change-refocus-skipped', { reason: 'composer-missing' });
    return;
  }
  if (shouldLog) logComposerDiagnostics('session-change-refocus-requested');
  composerInput.value.focus();
  if (shouldLog) logComposerDiagnostics('session-change-refocus-complete');
});
</script>

<template>
  <section class="chat-pane" aria-label="Chat">
    <div v-if="selectedSession" class="chat-pane__conversation">
      <header class="chat-pane__context">
        <div class="chat-pane__context-main">
          <strong>{{ selectedSession.name }}</strong>
          <span class="chat-pane__mission-line">{{ selectedSession.mission?.text || 'No mission set' }}</span>
          <span class="chat-pane__context-meta" :title="selectedSession.workingDir || selectedSession.projectPath">
            {{ selectedSession.projectPath || selectedSession.workingDir || 'No folder' }}
          </span>
        </div>
        <div class="chat-pane__context-details">
          <span>{{ getCliDisplayName(selectedSession.cliType) }}</span>
          <span class="chat-pane__context-usage" :class="`chat-pane__context-usage--${selectedContextLevel}`" :title="contextTitle">
            <ContextSparkline
              :samples="selectedSession.contextHistory"
              :window="selectedUsage?.window"
              :limits="selectedContextLimits"
              :width="72"
              :height="20"
            />
            {{ contextLabel || 'Context unavailable' }}
          </span>
          <span class="chat-pane__state"><i :style="{ backgroundColor: getActivityColor(activity(selectedSession.id)) }" />{{ activity(selectedSession.id) }} · {{ sessionState(selectedSession) }}</span>
        </div>
      </header>

      <div ref="thread" class="chat-pane__thread" aria-live="polite" @scroll.passive="onThreadScroll" @contextmenu="onThreadContextMenu">
        <div v-if="chat.historyErrorFor(selectedSession.id)" class="chat-pane__history-error" role="alert">
          Chat history could not be loaded: {{ chat.historyErrorFor(selectedSession.id) }}
        </div>
        <div v-if="!messages.length" class="chat-pane__empty">No messages yet.</div>
        <article
          v-for="message in messages"
          :key="message.id"
          class="chat-pane__message"
          :class="{ 'chat-pane__message--user': chatOriginLabel(message.record), 'chat-pane__message--failed': message.status === 'failed' }"
        >
          <span v-if="chatOriginLabel(message.record)" class="chat-pane__origin" :class="{ 'chat-pane__origin--broadcast': message.record.broadcast }">{{ chatOriginLabel(message.record) }}</span>
          <p class="chat-pane__text">
            <template v-for="(segment, index) in splitChatLinks(message.record.text)" :key="`${message.id}:${index}`">
              <a v-if="segment.href" :href="segment.href" @click.prevent="openExternal(segment.href)">{{ segment.text }}</a>
              <template v-else>{{ segment.text }}</template>
            </template>
          </p>
          <button
            v-if="message.record.filePath || message.record.filename"
            class="chat-pane__file focusable"
            type="button"
            :disabled="!message.record.artifactId || !message.record.attachmentId"
            @click="openAttachment(message)"
          >
            <span class="chat-pane__file-icon">{{ message.record.mimeType?.startsWith('image/') ? '▧' : '▤' }}</span>
            <span class="chat-pane__file-copy">
              <strong>{{ message.record.filename || message.record.filePath?.split(/[\\/]/).at(-1) }}</strong>
              <small>{{ formatChatFileSize(message.record.sizeBytes) || message.record.mimeType || 'Attachment' }}</small>
            </span>
            <span v-if="message.record.artifactId && message.record.attachmentId" class="chat-pane__file-save" @click.stop="saveAttachment(message)">Save</span>
          </button>
          <footer class="chat-pane__message-meta">
            <time :datetime="new Date(message.record.at).toISOString()">{{ time(message.record.at) }}</time>
            <span v-if="message.status === 'sending'">Sending…</span>
            <span v-else-if="message.status === 'sent'">Sent</span>
            <button v-else-if="message.status === 'failed'" type="button" @click="retry(message)">Failed · retry</button>
          </footer>
          <span v-if="message.error" class="chat-pane__error">{{ message.error }}</span>
        </article>
      </div>

      <div v-if="selectedSession.frozen" class="chat-pane__frozen" role="status">This session is frozen and cannot receive messages.</div>
      <div v-if="pasteUpload.isUploading(selectedSession.id)" class="chat-pane__paste-uploading" role="status">
        Uploading {{ pasteUpload.uploadingFile(selectedSession.id)?.filename }}
        · {{ formatChatFileSize(pasteUpload.uploadingFile(selectedSession.id)?.sizeBytes) }}
      </div>
      <div v-if="pasteUpload.errorFor(selectedSession.id)" class="chat-pane__paste-error" role="alert">
        <span>{{ pasteUpload.errorFor(selectedSession.id) }}</span>
        <button type="button" aria-label="Dismiss paste error" @click="pasteUpload.clearError(selectedSession.id)">×</button>
      </div>
      <div v-if="attachment" class="chat-pane__selected-file">
        <span>
          📎 {{ attachmentDetails?.filename || attachment.split(/[\\/]/).at(-1) }}
          <small v-if="attachmentDetails?.sizeBytes !== undefined">{{ formatChatFileSize(attachmentDetails.sizeBytes) }}</small>
        </span>
        <button type="button" aria-label="Remove attachment" @click="chat.setAttachment(selectedSession.id, null)">×</button>
      </div>
      <form class="chat-pane__composer" @submit.prevent="send">
        <textarea
          ref="composerInput"
          v-model="draft"
          class="chat-pane__input"
          data-autofocus
          rows="2"
          :placeholder="`Message ${selectedSession.name}…`"
          title="Enter a new line · Ctrl+Enter to send"
          @input="resizeComposer"
          @paste="onComposerPaste"
          @keydown="onComposerKey"
          @contextmenu="onComposerContextMenu"
        />
        <div class="chat-pane__composer-actions">
          <AppButton variant="secondary" size="sm" class="focusable" type="button" title="Attach a file" @click="pickAttachment">📎</AppButton>
          <AppButton variant="primary" size="sm" class="focusable" type="submit" :disabled="!canSend">Send</AppButton>
        </div>
      </form>
      <div class="chat-pane__hint">Ctrl+Enter to send · Enter for a new line · Draft is kept per session</div>
    </div>

    <div v-else class="chat-pane__empty">Select a session from the sidebar to view its chat.</div>
  </section>
</template>

<style scoped>
.chat-pane {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  box-sizing: border-box;
  container-type: inline-size;
  color: var(--text-primary);
  background: var(--bg-primary);
  font-size: var(--font-size-sm);
}

.chat-pane__conversation { display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr) auto auto auto; min-width: 0; min-height: 0; }
.chat-pane__context { display: flex; min-width: 0; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--spacing-md); padding: var(--spacing-sm) var(--spacing-md); background: var(--bg-secondary); border-bottom: 1px solid var(--border); }
.chat-pane__context-main, .chat-pane__context-details { display: flex; min-width: 0; flex-direction: column; gap: 3px; }
.chat-pane__context-main { flex: 1 1 14rem; }
.chat-pane__context-main strong { min-width: 0; overflow-wrap: anywhere; font-size: var(--font-size-md); }
.chat-pane__mission-line, .chat-pane__context-meta { overflow: hidden; color: var(--text-secondary); text-overflow: ellipsis; white-space: nowrap; }
.chat-pane__context-meta { max-width: 100%; color: var(--text-dim); font-size: 11px; }
.chat-pane__context-details { max-width: 100%; align-items: flex-end; flex: 0 1 auto; color: var(--text-secondary); font-size: 11px; }
.chat-pane__context-usage, .chat-pane__state { display: inline-flex; min-width: 0; max-width: 100%; flex-wrap: wrap; align-items: center; gap: 5px; overflow-wrap: anywhere; }
.chat-pane__context-usage--warn { color: var(--status-blocked); }
.chat-pane__context-usage--hot { color: var(--danger); }
.chat-pane__state i { display: inline-block; }

.chat-pane__thread { display: flex; min-width: 0; min-height: 0; flex-direction: column; gap: var(--spacing-sm); overflow: auto; padding: var(--spacing-md); }
.chat-pane__history-error { min-width: 0; padding: var(--spacing-sm) var(--spacing-md); color: var(--danger); background: var(--bg-secondary); border-radius: var(--radius-sm); overflow-wrap: anywhere; }
.chat-pane__empty { display: grid; min-width: 0; place-items: center; color: var(--text-dim); }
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
.chat-pane__frozen { min-width: 0; padding: 5px var(--spacing-md); color: var(--text-secondary); background: var(--bg-tertiary); overflow-wrap: anywhere; }
.chat-pane__selected-file { display: flex; min-width: 0; align-items: center; justify-content: space-between; gap: var(--spacing-sm); padding: 4px var(--spacing-md); color: var(--text-secondary); background: var(--bg-secondary); }
.chat-pane__selected-file > span { min-width: 0; overflow-wrap: anywhere; }
.chat-pane__selected-file small { display: block; color: var(--text-dim); font-size: 10px; }
.chat-pane__selected-file button { color: var(--text-secondary); background: transparent; border: 0; cursor: pointer; }
.chat-pane__paste-uploading, .chat-pane__paste-error { display: flex; min-width: 0; align-items: center; justify-content: space-between; gap: var(--spacing-sm); padding: 4px var(--spacing-md); color: var(--text-secondary); background: var(--bg-secondary); overflow-wrap: anywhere; }
.chat-pane__paste-error { color: var(--danger); }
.chat-pane__paste-error button { flex: 0 0 auto; color: inherit; background: transparent; border: 0; cursor: pointer; }
.chat-pane__composer { display: flex; min-width: 0; align-items: flex-end; gap: var(--spacing-sm); padding: var(--spacing-sm); border-top: 1px solid var(--border); }
.chat-pane__composer-actions { display: flex; flex: 0 0 auto; flex-direction: column; gap: var(--spacing-xs); }
.chat-pane__input { flex: 1; min-width: 0; min-height: 40px; max-height: 30vh; box-sizing: border-box; overflow-y: hidden; padding: var(--spacing-sm) var(--spacing-md); color: var(--text-primary); font: inherit; font-size: var(--font-size-md); background: var(--bg-secondary); border: 1px solid var(--border); border-radius: var(--radius-sm); resize: none; }
.chat-pane__hint { min-width: 0; padding: 0 var(--spacing-md) var(--spacing-xs); color: var(--text-dim); font-size: 10px; overflow-wrap: anywhere; }

@media (max-width: 680px) {
  .chat-pane__context { align-items: flex-start; flex-direction: column; gap: var(--spacing-xs); }
  .chat-pane__context-details { align-items: flex-start; flex-direction: row; flex-wrap: wrap; }
  .chat-pane__message { max-width: 92%; }
}

/* A dock split can be narrow even while the application viewport is wide. */
@container (max-width: 300px) {
  .chat-pane__context { align-items: flex-start; flex-direction: column; gap: var(--spacing-xs); padding-inline: var(--spacing-sm); }
  .chat-pane__context-details { align-items: flex-start; flex-direction: row; flex-wrap: wrap; }
  .chat-pane__thread { padding-inline: var(--spacing-sm); }
  .chat-pane__composer { padding-inline: var(--spacing-xs); }
  .chat-pane__hint { padding-inline: var(--spacing-sm); }
}

@container (max-width: 180px) {
  .chat-pane__context-usage :deep(.context-sparkline) { display: none; }
}
</style>
