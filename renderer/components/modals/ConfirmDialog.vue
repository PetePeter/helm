<script setup lang="ts">
import AppButton from '../common/AppButton.vue';
/**
 * Generic confirmation dialog with shared modal-stack and gamepad handling.
 */
import { onBeforeUnmount, ref, watch } from 'vue';
import { SELECTION_KEYS, useModalStack } from '../../composables/useModalStack.js';
import { toDirection } from '../../utils.js';

export interface ConfirmDialogButton {
  id: string;
  label: string;
  variant?: 'default' | 'primary' | 'secondary' | 'danger' | 'ghost';
}

const props = withDefaults(defineProps<{
  visible: boolean;
  modalId: string;
  title: string;
  ariaLabel: string;
  buttons: readonly ConfirmDialogButton[];
  selectedIndex?: number;
  cancelActionId?: string;
  autoClose?: boolean;
  directionMode?: 'horizontal' | 'any';
  modalClass?: string;
  /** Draw above every other modal, for a question that can arrive while any of them is open. */
  onTop?: boolean;
}>(), {
  cancelActionId: undefined,
  autoClose: true,
  directionMode: 'any',
  modalClass: 'close-confirm-modal',
  selectedIndex: 0,
  onTop: false,
});

const emit = defineEmits<{
  (e: 'action', actionId: string): void;
  (e: 'cancel'): void;
  (e: 'update:visible', value: boolean): void;
  (e: 'update:selectedIndex', value: number): void;
}>();

const modalStack = useModalStack();
const internalSelectedIndex = ref(props.selectedIndex);

watch(() => props.visible, (v) => {
  if (v) {
    syncSelectedIndex(0);
    modalStack.push({ id: props.modalId, handler: handleButton, interceptKeys: SELECTION_KEYS });
  } else {
    modalStack.pop(props.modalId);
  }
}, { immediate: true });

// A parent may drop an open dialog with v-if: left on the stack it would swallow every later button.
onBeforeUnmount(() => { modalStack.pop(props.modalId); });

watch(() => props.selectedIndex, (index) => {
  internalSelectedIndex.value = clampIndex(index);
});

function clampIndex(index: number): number {
  if (props.buttons.length === 0) return 0;
  return (index + props.buttons.length) % props.buttons.length;
}

function syncSelectedIndex(index: number): void {
  const clamped = clampIndex(index);
  internalSelectedIndex.value = clamped;
  emit('update:selectedIndex', clamped);
}

function moveSelection(delta: number): void {
  syncSelectedIndex(internalSelectedIndex.value + delta);
}

function close(): void {
  emit('update:visible', false);
}

function actionForIndex(index: number): string | undefined {
  return props.buttons[clampIndex(index)]?.id;
}

function selectAction(actionId: string): void {
  if (actionId === props.cancelActionId) {
    emit('cancel');
    close();
  } else {
    emit('action', actionId);
    if (props.autoClose) close();
  }
}

function handleButton(button: string): boolean {
  const dir = toDirection(button);
  if (dir && (props.directionMode === 'any' || dir === 'left' || dir === 'right')) {
    moveSelection(dir === 'left' || dir === 'up' ? -1 : 1);
    return true;
  }
  if (button === 'Tab' || button === 'ShiftTab') {
    moveSelection(button === 'ShiftTab' ? -1 : 1);
    return true;
  }
  if (button === 'A') {
    const actionId = actionForIndex(internalSelectedIndex.value);
    if (actionId) selectAction(actionId);
    return true;
  }
  if (button === 'B') {
    emit('cancel');
    close();
    return true;
  }
  return true;
}

function onButtonClick(actionId: string): void {
  selectAction(actionId);
}

function buttonVariant(button: ConfirmDialogButton): 'primary' | 'secondary' | 'danger' | 'ghost' {
  if (!button.variant || button.variant === 'default') return 'secondary';
  return button.variant;
}

function buttonClass(index: number): Record<string, boolean> {
  return {
    'app-button--focused': internalSelectedIndex.value === index,
  };
}

function suppressActivationKey(e: KeyboardEvent): void {
  if (e.key === ' ' || e.key === 'Spacebar') {
    e.preventDefault();
  }
}

defineExpose({ handleButton, syncSelectedIndex, selectedIndex: internalSelectedIndex });
</script>

<template>
  <Teleport to="body">
    <div
      v-if="visible"
      class="modal-overlay modal--visible"
      :class="{ 'confirm-overlay--on-top': onTop }"
      role="dialog"
      :aria-label="ariaLabel"
    >
      <div class="modal" :class="modalClass">
        <div class="modal-header">
          <h3 class="modal-title">{{ title }}</h3>
        </div>
        <slot />
        <div class="modal-footer">
          <AppButton
            v-for="(button, index) in buttons"
            :key="button.id"
            :variant="buttonVariant(button)"
            :class="buttonClass(index)"
            tabindex="-1"
            @keydown="suppressActivationKey"
            @click="onButtonClick(button.id)"
          >{{ button.label }}</AppButton>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.confirm-overlay--on-top {
  z-index: 2000;
}

.close-confirm-modal {
  max-width: 320px;
  text-align: center;
}

.close-confirm-modal .modal-footer {
  gap: 12px;
}
</style>
