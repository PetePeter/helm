<script setup lang="ts">
/**
 * Close factory: the live checklist from factory:close-check plus a type-the-name confirm
 * (docs/software-factory.md, Closing a factory). Close fires only when every MUST check passes
 * and the typed name matches exactly; warnings show but never block. factory:delete applies the
 * same rule again, so a refusal (the floor changed in between) is shown inline.
 *
 * Force close: skips every check and the typed name. Closes every member with no
 * memory pass, in-progress plans go back to coding; "Discard worktrees & branches" drops the work,
 * otherwise the next spawn for the same plan reuses it (factory:force-close, desktop only).
 *
 * Gamepad: D-pad moves between the name field, Cancel and Close (focus starts on Cancel);
 * A activates; B closes. Not a ConfirmDialog: its digit/space interception would eat typing.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import AppButton from '../common/AppButton.vue';
import { useModalStack, type InterceptKey } from '../../composables/useModalStack.js';
import { useAppStore } from '../../stores/app.js';
import { useFactories } from '../../stores/factories.js';
import { factoryClient } from '../../ipc/clients.js';
import { toDirection } from '../../utils.js';
import { canClose, CLOSE_CHECK_LABELS, createRechecker, refusalText } from '../../factory/close-dialog.js';
import type { CloseReadiness } from '../../../src/session/factory-close.js';

const MODAL_ID = 'factory-close';
const INTERCEPT = new Set<InterceptKey>(['escape', 'tab']);
type Stop = 'name' | 'cancel' | 'close' | 'discard' | 'force';

const props = defineProps<{
  visible: boolean;
  factory: { id: string; name: string };
}>();
const emit = defineEmits<{ 'update:visible': [value: boolean]; closed: [factoryId: string] }>();

const appStore = useAppStore();
const store = useFactories();
const modalStack = useModalStack();

const readiness = ref<CloseReadiness | null>(null);
const checkError = ref<string | null>(null);
const checking = ref(false);
const closing = ref(false);
const refusal = ref<string | null>(null);
const typed = ref('');
const stop = ref<Stop>('cancel');
const nameInput = ref<HTMLInputElement | null>(null);
const discardWork = ref(false);
const STOPS: Stop[] = ['name', 'cancel', 'close', 'discard', 'force'];

const tag = () => `${props.factory.name} (${props.factory.id})`;
const enabled = computed(() => canClose({
  readiness: readiness.value, checking: checking.value, closing: closing.value, typed: typed.value, name: props.factory.name,
}));
const failing = computed(() => readiness.value?.checks.filter(check => !check.ok).length ?? 0);

const rechecker = createRechecker(
  () => factoryClient.factoryCloseCheck(props.factory.id),
  result => {
    if ('readiness' in result) {
      readiness.value = result.readiness;
      checkError.value = null;
      const failed = result.readiness.checks.filter(check => !check.ok).map(check => check.id);
      console.info(`[FactoryClose] check ${tag()}: ${result.readiness.ok ? 'ready' : `blocked by ${failed.join(', ')}`}`
        + `${result.readiness.warnings.length ? `; warnings ${result.readiness.warnings.map(w => w.id).join(', ')}` : ''}`);
    } else {
      readiness.value = null;
      checkError.value = refusalText(result.error);
      console.warn(`[FactoryClose] check ${tag()} failed:`, checkError.value);
    }
  },
  value => { checking.value = value; },
);

function move(delta: number): void {
  let index = STOPS.indexOf(stop.value);
  // Close is skipped while disabled, so the pad never rests on a dead button.
  do index = (index + delta + STOPS.length) % STOPS.length;
  while (STOPS[index] === 'close' && !enabled.value);
  stop.value = STOPS[index];
  if (stop.value === 'name') nameInput.value?.focus();
  else nameInput.value?.blur();
}

function dismiss(): void {
  emit('update:visible', false);
}

async function confirm(): Promise<void> {
  if (!enabled.value) return;
  closing.value = true;
  refusal.value = null;
  console.info(`[FactoryClose] close attempt ${tag()}`);
  try {
    const result = await factoryClient.factoryDelete(props.factory.id);
    console.info(`[FactoryClose] closed ${tag()}; sessions closed: ${result.closedSessionIds.join(', ') || 'none'}`);
    emit('closed', props.factory.id);
    dismiss();
    await store.refresh();
  } catch (error) {
    refusal.value = refusalText(error);
    console.warn(`[FactoryClose] close refused ${tag()}:`, refusal.value);
    rechecker.now();
  } finally {
    closing.value = false;
  }
}

async function forceClose(): Promise<void> {
  if (closing.value) return;
  closing.value = true;
  refusal.value = null;
  console.warn(`[FactoryClose] FORCE close ${tag()} (discard work: ${discardWork.value})`);
  try {
    const result = await factoryClient.factoryForceClose(props.factory.id, discardWork.value);
    console.info(`[FactoryClose] force closed ${tag()}; sessions closed: ${result.closedSessionIds.join(', ') || 'none'}; plans back to coding: ${result.resetPlans.join(', ') || 'none'}`
      + `${result.leftBehind.length ? `; left behind: ${result.leftBehind.join(' | ')}` : ''}`);
    emit('closed', props.factory.id);
    dismiss();
    await store.refresh();
  } catch (error) {
    refusal.value = refusalText(error);
    console.warn(`[FactoryClose] force close failed ${tag()}:`, refusal.value);
  } finally {
    closing.value = false;
  }
}

function activate(target: Stop): void {
  if (target === 'name') nameInput.value?.focus();
  else if (target === 'cancel') dismiss();
  else if (target === 'discard') discardWork.value = !discardWork.value;
  else if (target === 'force') void forceClose();
  else void confirm();
}

function handleButton(button: string): boolean {
  const direction = toDirection(button);
  if (direction) { move(direction === 'left' || direction === 'up' ? -1 : 1); return true; }
  if (button === 'Tab' || button === 'ShiftTab') { move(button === 'ShiftTab' ? -1 : 1); return true; }
  if (button === 'A') { activate(stop.value); return true; }
  if (button === 'B') { dismiss(); return true; }
  return true;
}

watch(() => props.visible, visible => {
  if (visible) {
    readiness.value = null;
    checkError.value = null;
    refusal.value = null;
    typed.value = '';
    discardWork.value = false;
    stop.value = 'cancel';
    modalStack.push({ id: MODAL_ID, handler: handleButton, interceptKeys: INTERCEPT });
    console.info(`[FactoryClose] open ${tag()}`);
    rechecker.now();
  } else {
    rechecker.cancel();
    modalStack.pop(MODAL_ID);
  }
}, { immediate: true });

// Re-check when the factory or the session list changes (not on activity ticks).
const factoryNode = computed(() => store.factories.find(factory => factory.id === props.factory.id));
const sessionKey = computed(() => appStore.state.sessions.map(session => session.id).join('|'));
watch([factoryNode, sessionKey], () => { if (props.visible) rechecker.schedule(); });

// A check that disables Close moves the pad off it.
watch(enabled, ok => { if (!ok && stop.value === 'close') stop.value = 'cancel'; });

onBeforeUnmount(() => {
  rechecker.cancel();
  modalStack.pop(MODAL_ID);
});

defineExpose({ handleButton, stop });
</script>

<template>
  <Teleport to="body">
    <div v-if="visible" class="modal-overlay modal--visible" role="dialog" aria-label="Close factory">
      <div class="modal factory-close">
        <div class="modal-header">
          <h3 class="modal-title">Close factory {{ factory.name }}?</h3>
        </div>
        <div class="modal-body factory-close__body">
          <p class="factory-close__lead">Closing is allowed only when every check passes.</p>

          <p v-if="checkError" class="factory-close__error" role="alert">Could not check: {{ checkError }}</p>
          <p v-else-if="!readiness" class="factory-close__checking" role="status">Checking…</p>
          <ul v-else class="factory-close__checks" :aria-busy="checking">
            <li
              v-for="check in readiness.checks"
              :key="check.id"
              class="factory-close__check"
              :class="check.ok ? 'factory-close__check--ok' : 'factory-close__check--fail'"
              :data-check="check.id"
            >
              <span class="factory-close__mark" aria-hidden="true">{{ check.ok ? '✓' : '✗' }}</span>
              <span class="factory-close__text">
                <span class="factory-close__label">{{ CLOSE_CHECK_LABELS[check.id] }}</span>
                <small v-if="!check.ok" class="factory-close__detail">{{ check.detail }}</small>
              </span>
            </li>
          </ul>
          <p v-if="readiness && checking" class="factory-close__checking" role="status">Checking…</p>

          <p v-if="readiness?.warnings.length" class="factory-close__note" role="note">
            <b>Note:</b> {{ readiness.warnings.map(warning => warning.detail).join('. ') }}.
          </p>

          <p v-if="readiness?.ok" class="factory-close__scope">
            <b>Removed:</b> the factory record, its asks and floor log. The FM session closes.<br>
            <b>Kept:</b> plans, sequences, the repo and its branches.
          </p>

          <label class="factory-close__field">
            <span>Type the factory name to confirm</span>
            <input
              ref="nameInput"
              v-model="typed"
              class="factory-close__input"
              :class="{ 'factory-close__input--focused': stop === 'name' }"
              :placeholder="factory.name"
              :disabled="!readiness?.ok"
              spellcheck="false"
              autocomplete="off"
              aria-label="Factory name"
              @focus="stop = 'name'"
            >
          </label>

          <p v-if="refusal" class="factory-close__error" role="alert">Refused: {{ refusal }}</p>
          <p v-else-if="failing" class="factory-close__hint">{{ failing }} check{{ failing === 1 ? '' : 's' }} to clear first.</p>
        </div>
        <div class="factory-close__force">
          <label class="factory-close__discard" :class="{ 'factory-close__discard--focused': stop === 'discard' }">
            <input v-model="discardWork" type="checkbox" tabindex="-1" data-action="discard-work" @focus="stop = 'discard'">
            <span>Discard worktrees &amp; branches (otherwise kept and reused next spawn)</span>
          </label>
          <AppButton
            variant="danger"
            tabindex="-1"
            data-action="force-close-factory"
            :disabled="closing"
            :class="{ 'app-button--focused': stop === 'force' }"
            @click="forceClose"
          >Force close</AppButton>
        </div>
        <div class="modal-footer factory-close__footer">
          <AppButton
            variant="secondary"
            tabindex="-1"
            :class="{ 'app-button--focused': stop === 'cancel' }"
            @click="dismiss"
          >Cancel</AppButton>
          <AppButton
            variant="danger"
            tabindex="-1"
            data-action="close-factory"
            :disabled="!enabled"
            :class="{ 'app-button--focused': stop === 'close', 'factory-close__danger': enabled }"
            @click="confirm"
          >{{ closing ? 'Closing…' : 'Close factory' }}</AppButton>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.factory-close { max-width: 480px; }
.factory-close__body {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-sm);
  font-size: var(--font-size-md);
  color: var(--text-primary);
}
.factory-close__lead,
.factory-close__checking,
.factory-close__hint { margin: 0; color: var(--text-secondary); }
.factory-close__checks { display: flex; flex-direction: column; gap: var(--spacing-xs); margin: 0; padding: 0; list-style: none; }
.factory-close__check {
  display: flex;
  gap: var(--spacing-sm);
  align-items: flex-start;
  padding: var(--spacing-sm) var(--spacing-md);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg-tertiary);
}
.factory-close__check--fail {
  border-color: var(--danger-border);
  background: color-mix(in srgb, var(--danger) 9%, transparent);
}
.factory-close__check--ok .factory-close__mark { color: var(--success); }
.factory-close__check--fail .factory-close__mark { color: var(--danger); }
.factory-close__mark { font-weight: 600; }
.factory-close__text { display: flex; flex-direction: column; gap: 2px; }
.factory-close__detail { color: var(--text-secondary); font-size: var(--font-size-sm); }
.factory-close__note {
  margin: 0;
  padding: var(--spacing-sm) var(--spacing-md);
  border: 1px solid var(--warning);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--warning) 9%, transparent);
  font-size: var(--font-size-sm);
}
.factory-close__note b { color: var(--warning); }
.factory-close__scope { margin: 0; font-size: var(--font-size-sm); color: var(--text-secondary); }
.factory-close__scope b { color: var(--text-primary); }
.factory-close__field { display: flex; flex-direction: column; gap: var(--spacing-xs); font-size: var(--font-size-sm); color: var(--text-secondary); }
.factory-close__input {
  padding: var(--spacing-sm) var(--spacing-md);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg-primary);
  color: var(--text-primary);
  font: inherit;
  font-size: var(--font-size-md);
}
.factory-close__input:focus,
.factory-close__input--focused { outline: none; border-color: var(--accent); }
.factory-close__input:disabled { opacity: 0.5; }
.factory-close__error {
  margin: 0;
  padding: var(--spacing-sm) var(--spacing-md);
  border: 1px solid var(--danger-border);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--danger) 9%, transparent);
  color: var(--danger);
  font-size: var(--font-size-sm);
}
.factory-close__force {
  display: flex;
  gap: var(--spacing-md);
  align-items: center;
  justify-content: space-between;
  padding: var(--spacing-sm) var(--spacing-md);
  border-top: 1px solid var(--border);
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}
.factory-close__discard { display: flex; gap: var(--spacing-xs); align-items: center; padding: 2px var(--spacing-xs); border: 1px solid transparent; border-radius: var(--radius-md); }
.factory-close__discard--focused { border-color: var(--accent); }
.factory-close__footer { gap: var(--spacing-md); justify-content: flex-end; }
.factory-close__danger { background: var(--danger); color: var(--bg-primary); }
</style>
