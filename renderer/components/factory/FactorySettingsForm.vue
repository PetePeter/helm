<script setup lang="ts">
/**
 * Factory settings: name, target branch, worker cap, push. Sends only what
 * changed, through the store; the backend stays the authority and its refusal
 * is shown as written rather than guessed at.
 */
import { reactive, ref } from 'vue';
import AppButton from '../common/AppButton.vue';
import { useFactories } from '../../stores/factories.js';
import { buildFactoryPatch, draftFromFactory, type FactorySettingsResult } from '../../factory/factory-settings.js';
import type { FactoryNode } from '../../../src/types/factory.js';

const props = defineProps<{ factory: FactoryNode }>();
const emit = defineEmits<{ close: [] }>();

const store = useFactories();
const draft = reactive(draftFromFactory(props.factory));
const errors = ref<FactorySettingsResult['errors']>({});
const failure = ref('');
const saving = ref(false);

async function save(): Promise<void> {
  const result = buildFactoryPatch(props.factory, draft);
  errors.value = result.errors;
  failure.value = '';
  if (Object.keys(result.errors).length) return;
  if (!Object.keys(result.patch).length) {
    emit('close');
    return;
  }
  saving.value = true;
  try {
    const outcome = await store.update(props.factory.id, result.patch);
    if (outcome.ok) emit('close');
    else failure.value = outcome.error;
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <form class="factory-settings" aria-label="Factory settings" @submit.prevent="save" @keydown.esc.stop="emit('close')">
    <label class="factory-settings__field">
      <span>Name</span>
      <input v-model="draft.name" class="focusable" data-autofocus maxlength="80" aria-label="Factory name" />
      <small v-if="errors.name" class="factory-settings__error">{{ errors.name }}</small>
    </label>
    <label class="factory-settings__field">
      <span>Target branch</span>
      <input v-model="draft.targetBranch" class="focusable factory-settings__mono" aria-label="Target branch" />
      <small v-if="errors.targetBranch" class="factory-settings__error">{{ errors.targetBranch }}</small>
    </label>
    <label class="factory-settings__field factory-settings__field--narrow">
      <span>Max workers</span>
      <input v-model="draft.maxWorkers" class="focusable" type="number" min="1" step="1" aria-label="Max workers" />
      <small v-if="errors.maxWorkers" class="factory-settings__error">{{ errors.maxWorkers }}</small>
    </label>
    <label class="factory-settings__check">
      <input v-model="draft.pushToRemote" class="focusable" type="checkbox" />
      <span>Push to remote</span>
    </label>
    <div class="factory-settings__actions">
      <AppButton type="submit" size="sm" class="focusable" :disabled="saving">Save</AppButton>
      <AppButton variant="secondary" size="sm" class="focusable" @click="emit('close')">Cancel</AppButton>
    </div>
    <small v-if="failure" class="factory-settings__error factory-settings__failure" role="alert">{{ failure }}</small>
  </form>
</template>

<style scoped>
.factory-settings {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: var(--spacing-sm) var(--spacing-md);
  margin: var(--spacing-sm) var(--spacing-md) 0;
  padding: var(--spacing-sm) var(--spacing-md);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg-secondary);
  font-size: var(--font-size-sm);
}
.factory-settings__field {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
  flex: 1 1 160px;
  min-width: 0;
  color: var(--text-secondary);
}
.factory-settings__field--narrow { flex: 0 0 110px; }
.factory-settings__field input {
  padding: var(--spacing-xs) var(--spacing-sm);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-primary);
  color: var(--text-primary);
  font: inherit;
  font-size: var(--font-size-md);
}
.factory-settings__mono { font-family: var(--font-mono); }
.factory-settings__field input:focus-visible,
.factory-settings__check input:focus-visible { outline: none; box-shadow: var(--focus-ring); }
.factory-settings__check {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  align-self: flex-end;
  padding-bottom: var(--spacing-xs);
  color: var(--text-primary);
  font-size: var(--font-size-md);
}
.factory-settings__actions { display: flex; gap: var(--spacing-sm); align-self: flex-end; }
.factory-settings__error { color: var(--danger); }
.factory-settings__failure { flex-basis: 100%; }
</style>
