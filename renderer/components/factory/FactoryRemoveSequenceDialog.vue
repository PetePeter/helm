<script setup lang="ts">
/**
 * The question behind the X on a sequence's band: who stops, what stays, Cancel or Remove, nothing to
 * type. The main process words nothing and trusts nothing: it says who would stop, and Remove sends
 * those ids back. When someone else would stop by then, it answers with a new question instead.
 */
import { computed, onMounted, ref } from 'vue';
import ConfirmDialog, { type ConfirmDialogButton } from '../modals/ConfirmDialog.vue';
import { factoryClient } from '../../ipc/clients.js';
import { useFactories } from '../../stores/factories.js';
import { refusalText } from '../../factory/close-dialog.js';
import { removalLines, toldBy } from '../../factory/remove-sequence.js';
import type { SequenceRemovalQuestion } from '../../../src/session/factory-close.js';

const props = defineProps<{ factoryId: string; sequence: { id: string; title: string } }>();
const emit = defineEmits<{ close: [] }>();

const store = useFactories();
const question = ref<SequenceRemovalQuestion | null>(null);
const failure = ref('');
const changed = ref(false);
const removing = ref(false);
const selected = ref(0);
/** Removed, but these sessions could not be closed. */
const leftBehind = ref<string[]>([]);

const CANCEL: ConfirmDialogButton = { id: 'cancel', label: 'Cancel', variant: 'secondary' };
const buttons = computed<ConfirmDialogButton[]>(() => leftBehind.value.length ? [{ ...CANCEL, label: 'Close' }] : question.value
  ? [CANCEL, { id: 'remove', label: removing.value ? 'Removing…' : 'Remove', variant: 'danger' }]
  : [CANCEL]);

onMounted(async () => {
  try {
    question.value = await factoryClient.factoryRemoveSequenceQuestion(props.factoryId, props.sequence.id);
  } catch (error) {
    failure.value = refusalText(error);
  }
});

async function remove(): Promise<void> {
  if (!question.value || removing.value) return;
  removing.value = true;
  failure.value = '';
  try {
    const result = await factoryClient.factoryRemoveSequence(props.factoryId, props.sequence.id, toldBy(question.value));
    if (!result.removed) {
      question.value = result.question;
      changed.value = true;
      selected.value = 0; // a new question starts on Cancel again
      return;
    }
    console.info(`[FactoryRemove] ${props.sequence.title} (${props.sequence.id}) removed; sessions closed: ${result.closedSessionIds.join(', ') || 'none'}`
      + `${result.leftBehind.length ? `; left behind: ${result.leftBehind.join(' | ')}` : ''}`);
    leftBehind.value = result.leftBehind;
    selected.value = 0;
    if (!result.leftBehind.length) emit('close');
    await store.refresh();
  } catch (error) {
    failure.value = refusalText(error);
    console.warn(`[FactoryRemove] ${props.sequence.title} (${props.sequence.id}) not removed:`, failure.value);
  } finally {
    removing.value = false;
  }
}
</script>

<template>
  <ConfirmDialog
    visible
    modal-id="factory-remove-sequence"
    :title="leftBehind.length ? `${sequence.title} was removed` : `Remove ${sequence.title} from this factory?`"
    ariaLabel="Remove sequence from factory"
    :buttons="buttons"
    :selected-index="selected"
    :auto-close="false"
    cancel-action-id="cancel"
    modal-class="factory-remove"
    @update:selected-index="selected = $event"
    @action="remove"
    @cancel="emit('close')"
  >
    <div v-if="leftBehind.length" class="modal-body factory-remove__body" role="alert">
      <p>These sessions could not be closed and may still run. Close them from the session list.</p>
      <p v-for="line in leftBehind" :key="line" class="factory-remove__failure">{{ line }}</p>
    </div>
    <div v-else class="modal-body factory-remove__body">
      <p v-if="changed" class="factory-remove__changed" role="alert">This changed since you were asked. Nothing was closed; please look again.</p>
      <p v-if="failure" class="factory-remove__failure" role="alert">{{ failure }}</p>
      <p v-if="!question && !failure" role="status">Checking…</p>
      <p v-for="(line, index) in question ? removalLines(question) : []" :key="index"><b>{{ line.label }}:</b> {{ line.text }}</p>
    </div>
  </ConfirmDialog>
</template>

<style>
/* Not scoped: ConfirmDialog renders this class on its own root. */
.factory-remove { max-width: 480px; }
</style>
<style scoped>
.factory-remove__body {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-sm);
  font-size: var(--font-size-md);
  color: var(--text-secondary);
}
.factory-remove__body p { margin: 0; overflow-wrap: anywhere; }
.factory-remove__body b { color: var(--text-primary); }
.factory-remove__body .factory-remove__changed { color: var(--warning); }
.factory-remove__body .factory-remove__failure { color: var(--danger); }
</style>
