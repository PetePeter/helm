<script setup lang="ts">
/**
 * BroadcastModal: type one notice, see who gets it, send it (docs/broadcast.md).
 *
 * Keyboard: Ctrl+Enter sends, Enter is a new line, Escape closes. Gamepad: the D-pad moves the
 * focus, A presses the focused button, B closes. Closing never stops a send.
 */
import { computed, nextTick, onUnmounted, ref, watch } from 'vue';
import AppButton from '../common/AppButton.vue';
import { FORM_KEYS, useModalStack } from '../../composables/useModalStack.js';
import { useFocusTrap } from '../../composables/useFocusTrap.js';
import { useBroadcast } from '../../composables/useBroadcast.js';
import { broadcastModal } from '../../stores/modal-bridge.js';
import { broadcastResultLines, goesToLine, RECIPIENT_KIND_LABELS, skippedLine } from '../../broadcast-view.js';
import { toDirection } from '../../utils.js';

const MODAL_ID = 'broadcast';

const { state, canSend, close, setText, send, retry, loadPreview } = useBroadcast();
const modalStack = useModalStack();
const overlayRef = ref<HTMLElement | null>(null);
const inputRef = ref<HTMLTextAreaElement | null>(null);
const namesShown = ref(false);
const { onKeydown: trapTab } = useFocusTrap(overlayRef);

const count = computed(() => state.preview?.recipients.length ?? 0);
const skipped = computed(() => state.preview && skippedLine(state.preview.skipped));
const resultLines = computed(() => state.result ? broadcastResultLines(state.result) : []);
const failed = computed(() => state.result?.failed ?? []);

/** The one main button: what it says and does follows from where the send stands. */
const primary = computed(() => {
  if (state.phase === 'sending') return { label: 'Sending...', disabled: true, run: send };
  if (state.error) return { label: 'Try again', disabled: false, run: retry };
  if (state.phase === 'done') return null;
  if (state.previewError) return { label: 'Try again', disabled: false, run: retryPreview };
  if (failed.value.length) return { label: 'Try again', disabled: !canSend.value, run: send };
  return { label: count.value ? `Send to ${count.value}` : 'Send', disabled: !canSend.value, run: send };
});

watch(() => broadcastModal.visible, async visible => {
  if (!visible) return modalStack.pop(MODAL_ID);
  namesShown.value = false;
  modalStack.push({ id: MODAL_ID, handler: handleButton, interceptKeys: FORM_KEYS });
  await nextTick();
  inputRef.value?.focus();
}, { immediate: true });
onUnmounted(() => modalStack.pop(MODAL_ID));

// The pressed button turns off while sending, which would drop the focus out of the window.
watch(() => state.phase, async phase => {
  await nextTick();
  if (!broadcastModal.visible) return;
  if (phase === 'compose') inputRef.value?.focus();
  else overlayRef.value?.querySelector<HTMLElement>('.broadcast-modal__close')?.focus();
});

/** The pressed button turns off while the sessions are checked: move the focus before it is lost. */
function retryPreview(): void {
  inputRef.value?.focus();
  void loadPreview();
}

function handleButton(button: string): boolean {
  const direction = toDirection(button);
  if (direction) moveFocus(direction === 'up' || direction === 'left' ? -1 : 1);
  else if (button === 'A' && document.activeElement instanceof HTMLButtonElement) document.activeElement.click();
  else if (button === 'B') close();
  return true;
}

function moveFocus(step: number): void {
  const stops = Array.from(overlayRef.value?.querySelectorAll<HTMLElement>('textarea, button:not(:disabled)') ?? []);
  const at = stops.indexOf(document.activeElement as HTMLElement);
  stops[at < 0 ? 0 : (at + step + stops.length) % stops.length]?.focus();
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' && event.ctrlKey) {
    event.preventDefault();
    if (primary.value && !primary.value.disabled) void primary.value.run();
    return;
  }
  trapTab(event);
}

defineExpose({ handleButton });
</script>

<template>
  <Teleport to="body">
    <div
      v-if="broadcastModal.visible"
      ref="overlayRef"
      class="modal-overlay modal--visible"
      role="dialog"
      aria-modal="true"
      aria-label="Broadcast"
      @keydown="onKeydown"
    >
      <div class="modal broadcast-modal">
        <div class="broadcast-modal__head">
          <h3 class="modal-title">Broadcast</h3>
          <p class="broadcast-modal__hint">A notice to your sessions. They do not need to reply.</p>
        </div>

        <textarea
          ref="inputRef"
          class="broadcast-modal__text"
          rows="4"
          aria-label="Notice"
          :value="state.text"
          :readonly="state.phase !== 'compose'"
          @input="setText(($event.target as HTMLTextAreaElement).value)"
        />

        <div v-if="state.phase === 'compose'" class="broadcast-modal__section">
          <p v-if="state.previewError" class="broadcast-modal__error" role="alert">{{ state.previewError }}</p>
          <p v-else-if="!state.preview" class="broadcast-modal__hint">Checking sessions...</p>
          <template v-else>
            <div class="broadcast-modal__count">
              <span>{{ goesToLine(count) }}</span>
              <button
                v-if="count"
                type="button"
                class="broadcast-modal__names-toggle"
                :aria-expanded="namesShown"
                @click="namesShown = !namesShown"
              >{{ namesShown ? 'Hide names' : 'Show names' }}</button>
            </div>
            <ul v-if="namesShown && count" class="broadcast-modal__names">
              <li v-for="recipient in state.preview.recipients" :key="recipient.sessionId">
                <span class="broadcast-modal__name">{{ recipient.name }}</span>
                <span class="broadcast-modal__kind">{{ RECIPIENT_KIND_LABELS[recipient.kind] }}</span>
              </li>
            </ul>
            <p v-if="skipped" class="broadcast-modal__skipped">{{ skipped }}</p>
          </template>
        </div>

        <div class="broadcast-modal__outcome" role="status">
          <p v-for="line in resultLines" :key="line">{{ line }}</p>
          <template v-if="failed.length">
            <p class="broadcast-modal__error">Not sent to {{ failed.length }}:</p>
            <ul class="broadcast-modal__names">
              <li v-for="entry in failed" :key="entry.sessionId">
                <span class="broadcast-modal__name">{{ entry.name }}</span>
                <span class="broadcast-modal__kind">{{ entry.error }}</span>
              </li>
            </ul>
          </template>
          <p v-if="state.error" class="broadcast-modal__error">{{ state.error }}</p>
        </div>

        <div class="broadcast-modal__footer">
          <AppButton variant="secondary" class="broadcast-modal__close" @click="close">
            {{ state.phase === 'compose' ? 'Cancel' : 'Close' }}
          </AppButton>
          <AppButton v-if="primary" class="broadcast-modal__send" :disabled="primary.disabled" @click="primary.run()">
            {{ primary.label }}
          </AppButton>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
/* The approved picture: a quiet grey frame without header and footer lines, for this window only. */
.broadcast-modal {
  /* Drag the corner to resize. The limits keep it inside the Helm window, less the .modal margin. */
  width: 1040px;
  height: 680px;
  min-width: 360px;
  min-height: min(420px, calc(100vh - 16px));
  max-width: calc(100vw - 16px);
  max-height: calc(100vh - 16px);
  resize: both;
  gap: var(--spacing-md);
  padding: var(--spacing-lg);
  border: 1px solid var(--context-menu-border);
}
/* The text box takes the spare height; names and results scroll, so the buttons never leave the window. */
.broadcast-modal__head,
.broadcast-modal__footer { flex-shrink: 0; }

.broadcast-modal__hint,
.broadcast-modal__skipped {
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
}
.broadcast-modal__head { display: grid; gap: var(--spacing-xs); }

.broadcast-modal__text {
  flex: 1 1 0;
  min-height: 72px;
  width: 100%;
  padding: var(--spacing-sm) var(--spacing-md);
  background: var(--bg-primary);
  color: var(--text-primary);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  font-family: inherit;
  font-size: var(--font-size-md);
  line-height: 1.5;
  resize: none;
}
.broadcast-modal__text:focus { border-color: var(--accent); outline: none; }
.broadcast-modal__text:read-only { color: var(--text-secondary); }

.broadcast-modal__section,
.broadcast-modal__outcome {
  display: grid;
  gap: var(--spacing-sm);
  min-height: 0;
  overflow-y: auto;
  font-size: var(--font-size-md);
}
.broadcast-modal__outcome:empty { display: none; }

.broadcast-modal__count { display: flex; justify-content: space-between; gap: var(--spacing-sm); }
.broadcast-modal__names-toggle {
  padding: 0 var(--spacing-xs);
  background: none;
  border: 0;
  border-radius: var(--radius-sm);
  color: var(--accent);
  font: inherit;
  cursor: pointer;
}

.broadcast-modal__names {
  max-height: 220px;
  overflow-y: auto;
  padding: var(--spacing-xs) var(--spacing-md);
  background: var(--bg-primary);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  list-style: none;
}
.broadcast-modal__names li {
  display: flex;
  justify-content: space-between;
  gap: var(--spacing-md);
  padding: var(--spacing-xs) 0;
}
.broadcast-modal__name { min-width: 0; overflow-wrap: anywhere; }
.broadcast-modal__kind { color: var(--text-secondary); text-align: right; }
.broadcast-modal__error { color: var(--danger); overflow-wrap: anywhere; }

.broadcast-modal__footer { display: flex; justify-content: flex-end; gap: var(--spacing-sm); }
.broadcast-modal__footer .app-button { border: 1px solid transparent; border-radius: var(--radius-md); }
.broadcast-modal__footer .app-button--secondary { background: none; border-color: var(--context-menu-border); }
/* :focus, not :focus-visible: the gamepad moves the focus from script. */
.broadcast-modal__names-toggle:focus,
.broadcast-modal__footer .app-button:focus { outline: 2px solid var(--accent); outline-offset: 2px; }
/* Drawn inwards: the scrolling parent would cut an outer ring off. */
.broadcast-modal__names-toggle:focus { outline-offset: -2px; }
</style>
