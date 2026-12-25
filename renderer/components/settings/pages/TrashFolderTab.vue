<script setup lang="ts">
/**
 * TrashFolderTab.vue: the one folder for what may be deleted but cannot be (docs/trash-folder.md).
 */
import { onMounted, ref } from 'vue';
import AppButton from '../../common/AppButton.vue';
import { configClient } from '../../../ipc/clients.js';
import { useActiveProfileRole } from '../../../composables/useActiveProfileRole.js';
import AdminOnlyHint from '../primitives/AdminOnlyHint.vue';

const { isAdmin } = useActiveProfileRole();
const path = ref<string | null>(null);
const error = ref('');
const busy = ref(false);

onMounted(async () => { path.value = await configClient.configGetTrashFolder(); });

async function run(work: () => Promise<{ success: boolean; path?: string | null; error?: string }>): Promise<void> {
  busy.value = true;
  error.value = '';
  try {
    const result = await work();
    if (result.path !== undefined) path.value = result.path;
    if (!result.success) error.value = result.error ?? 'That did not work.';
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : String(caught);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="settings-trash-folder-panel">
    <div class="settings-panel__header">
      <span class="settings-panel__title">Trash folder</span>
    </div>

    <div class="settings-help">
      <p>What Helm or an AI session may delete but cannot, because a program still has it open, is moved to this folder.
        AI sessions are told about it. Helm never empties it: do that yourself whenever you like.</p>
      <p>Choose a folder on the <strong>same drive</strong> as your projects: moving is then instant. To another drive, Helm
        has to copy first. It cannot be in, or contain, a project or Helm's own data.</p>
    </div>

    <p class="trash-folder-path" :class="{ 'trash-folder-path--off': !path }">{{ path ?? 'Off: no folder chosen' }}</p>

    <div class="trash-folder-actions">
      <AppButton variant="primary" size="sm" class="focusable trash-folder-choose" :disabled="!isAdmin || busy"
        @click="run(() => configClient.configChooseTrashFolder())">{{ path ? 'Change folder' : 'Choose folder' }}</AppButton>
      <AppButton v-if="path" variant="secondary" size="sm" class="focusable trash-folder-open" :disabled="busy"
        @click="run(() => configClient.configOpenTrashFolder())">Open</AppButton>
      <AppButton v-if="path" variant="secondary" size="sm" class="focusable trash-folder-off" :disabled="!isAdmin || busy"
        @click="run(() => configClient.configClearTrashFolder())">Turn off</AppButton>
      <AdminOnlyHint :show="!isAdmin" />
    </div>
    <p v-if="error" class="trash-folder-error" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.trash-folder-path {
  margin: var(--spacing-sm) 0;
  color: var(--text-primary);
  font-size: var(--font-size-sm);
  overflow-wrap: anywhere;
  user-select: text;
}

.trash-folder-path--off {
  color: var(--text-dim);
}

.trash-folder-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--spacing-sm);
}

.trash-folder-error {
  color: var(--danger);
  font-size: var(--font-size-sm);
}
</style>
