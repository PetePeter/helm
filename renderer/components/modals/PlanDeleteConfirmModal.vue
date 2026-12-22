<script setup lang="ts">
/**
 * Plan archive confirmation modal. Legacy component and IPC names stay stable.
 *
 * Confirms archiving a plan item. Two buttons: Cancel / Archive.
 * Gamepad D-pad any direction toggles selection, A confirms, B cancels.
 */
import { computed, ref } from 'vue';
import ConfirmDialog from './ConfirmDialog.vue';

const MODAL_ID = 'plan-delete-confirm';

const props = defineProps<{
  visible: boolean;
  planTitle: string;
  itemKind?: string;
  title?: string;
  message?: string;
  confirmLabel?: string;
}>();

const emit = defineEmits<{
  (e: 'confirm'): void;
  (e: 'cancel'): void;
  (e: 'update:visible', value: boolean): void;
}>();

const selectedIndex = ref(0);
const dialog = ref<InstanceType<typeof ConfirmDialog> | null>(null);
const buttons = computed(() => [
  { id: 'cancel', label: 'Cancel' },
  { id: 'delete', label: props.confirmLabel ?? 'Archive', variant: 'danger' },
] as const);

function handleButton(button: string): boolean {
  dialog.value?.syncSelectedIndex(selectedIndex.value);
  return dialog.value?.handleButton(button) ?? true;
}

function onAction(action: string): void {
  if (action === 'delete') emit('confirm');
}

defineExpose({ handleButton, selectedIndex });
</script>

<template>
  <ConfirmDialog
    ref="dialog"
    :visible="visible"
    :modal-id="MODAL_ID"
    :title="title ?? 'Archive Plan Item'"
    :ariaLabel="`${title ?? 'Archive Plan Item'} confirmation`"
    :buttons="buttons"
    v-model:selected-index="selectedIndex"
    cancel-action-id="cancel"
    @action="onAction"
    @cancel="emit('cancel')"
    @update:visible="emit('update:visible', $event)"
  >
    <div id="planDeleteConfirmBody">
      <div v-if="message">{{ message }}</div>
      <div v-else>Archive {{ itemKind ?? 'plan item' }} <strong>{{ planTitle }}</strong>? It can still be opened by its P-number in the Archive.</div>
    </div>
  </ConfirmDialog>
</template>
