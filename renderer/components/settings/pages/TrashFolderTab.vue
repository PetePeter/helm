<script setup lang="ts">
/**
 * TrashFolderTab.vue: the one folder for what may be deleted but cannot be (docs/trash-folder.md).
 */
import { onMounted, ref } from 'vue';
import AppButton from '../../common/AppButton.vue';
import { configClient } from '../../../ipc/clients.js';
import { useActiveProfileRole } from '../../../composables/useActiveProfileRole.js';
import { useSettingAction } from '../../../composables/useSettingAction.js';
import AdminOnlyHint from '../primitives/AdminOnlyHint.vue';
import FolderSetting from '../primitives/FolderSetting.vue';

const { isAdmin } = useActiveProfileRole();
const path = ref<string | null>(null);
const { error, busy, run } = useSettingAction();

onMounted(async () => { path.value = await configClient.configGetTrashFolder(); });

async function change(work: () => Promise<{ success: boolean; path: string | null; error?: string }>): Promise<void> {
  const result = await run(work);
  if (result) path.value = result.path;
}
</script>

<template>
  <FolderSetting class="settings-trash-folder-panel" title="Trash folder" path-class="trash-folder-path" :path="path ?? 'Off: no folder chosen'" :off="!path" :error="error">
    <template #help>
      <p>What Helm or an AI session may delete but cannot, because a program still has it open, is moved to this folder.
        AI sessions are told about it. Helm never empties it: do that yourself whenever you like.</p>
      <p>Choose a folder on the <strong>same drive</strong> as your projects: moving is then instant. To another drive, Helm
        has to copy first. It cannot be in, or contain, a project or Helm's own data.</p>
    </template>
    <template #actions>
      <AppButton variant="primary" size="sm" class="focusable trash-folder-choose" :disabled="!isAdmin || busy"
        @click="change(() => configClient.configChooseTrashFolder())">{{ path ? 'Change folder' : 'Choose folder' }}</AppButton>
      <AppButton v-if="path" variant="secondary" size="sm" class="focusable trash-folder-open" :disabled="busy"
        @click="run(() => configClient.configOpenTrashFolder())">Open</AppButton>
      <AppButton v-if="path" variant="secondary" size="sm" class="focusable trash-folder-off" :disabled="!isAdmin || busy"
        @click="change(() => configClient.configClearTrashFolder())">Turn off</AppButton>
      <AdminOnlyHint :show="!isAdmin" />
    </template>
  </FolderSetting>
</template>
