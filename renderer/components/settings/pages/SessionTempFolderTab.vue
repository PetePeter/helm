<script setup lang="ts">
/**
 * SessionTempFolderTab.vue: where the temp folders of all sessions are (docs/session-temp-folder.md).
 * A change is only noted here; Helm makes it at its next start.
 */
import { computed, onMounted, ref } from 'vue';
import type { SessionTempFolderResult, SessionTempFolderStatus } from '../../../../src/types/session-temp-folder.js';
import AppButton from '../../common/AppButton.vue';
import ConfirmDialog from '../../modals/ConfirmDialog.vue';
import { useActiveProfileRole } from '../../../composables/useActiveProfileRole.js';
import { useSettingAction } from '../../../composables/useSettingAction.js';
import { configClient, recycleBinClient } from '../../../ipc/clients.js';
import { formatByteSize } from '../../../utils/byte-size.js';
import AdminOnlyHint from '../primitives/AdminOnlyHint.vue';
import FolderSetting from '../primitives/FolderSetting.vue';

const { isAdmin } = useActiveProfileRole();
const { error, busy, run } = useSettingAction();
const status = ref<SessionTempFolderStatus | null>(null);
const bytes = ref<number | null>(null);
const confirming = ref(false);
const confirmIndex = ref(0);

const locked = computed(() => !isAdmin.value || busy.value || !status.value);
/** After a damaged setting was replaced there is nothing to go back to. */
const canCancel = computed(() => status.value?.next && status.value.path !== 'Unknown');

onMounted(async () => {
  await run(async () => {
    status.value = await configClient.configGetSessionTempFolder();
    return { success: true };
  });
  bytes.value = (await recycleBinClient.recycleBinTempUsage().catch(() => null))?.totalBytes ?? null;
});

async function change(work: () => Promise<SessionTempFolderResult>): Promise<void> {
  const result = await run(work);
  if (result) status.value = result.status;
}

function onConfirm(action: string): void {
  confirming.value = false;
  if (action === 'continue') void change(() => configClient.configContinueWithoutOldSessionTemp());
}
</script>

<template>
  <FolderSetting title="Session temp folder" :path="status?.path ?? '…'" path-class="session-temp-path" :off="Boolean(status?.unavailable)" :error="error">
    <template #help>
      <p>Every session keeps its scratch files in a folder of its own, all in this place. Move them to another drive when this one
        is short on space. Helm makes its own <strong>stmp</strong> folder in the folder you choose, and leaves everything else there alone.</p>
      <p>The recycle bin must be empty in every profile. The change is made when Helm starts next: it copies the files of all
        sessions and checks the copy, and only then deletes the old ones. A network drive cannot be used.</p>
      <p>Outside your user folder, other people who use this PC may be able to read these files.</p>
    </template>

    <p v-if="status?.unavailable" class="session-temp-note session-temp-unavailable">
      Not in use now: {{ status.unavailable }}. New sessions use the normal temp folder of this PC. Nothing is deleted. Helm looks again when it starts next.
    </p>
    <p v-if="status?.next" class="session-temp-note session-temp-next">
      After the next restart of Helm: <strong>{{ status.next.path }}</strong>{{ status.next.isDefault ? ' (default)' : '' }}.
      <template v-if="status.next.withoutOld && status.unavailable">If the present folder is still not there, Helm goes on without its files.</template>
      <template v-else-if="bytes !== null">About {{ formatByteSize(bytes) }} will be copied.</template>
    </p>
    <p v-if="status?.problem" class="session-temp-note session-temp-problem">
      The last start could not move the files: {{ status.problem }}. Nothing is lost. Helm tries again at the next start.
    </p>

    <template #actions>
      <AppButton variant="primary" size="sm" class="focusable session-temp-choose" :disabled="locked"
        @click="change(() => configClient.configChooseSessionTempFolder())">Change folder</AppButton>
      <AppButton v-if="status && !status.isDefault && !status.next?.isDefault" variant="secondary" size="sm" class="focusable session-temp-default" :disabled="locked"
        @click="change(() => configClient.configUseDefaultSessionTempFolder())">Use the default</AppButton>
      <AppButton v-if="canCancel" variant="secondary" size="sm" class="focusable session-temp-cancel" :disabled="locked"
        @click="change(() => configClient.configCancelSessionTempFolder())">Cancel the change</AppButton>
      <AppButton v-if="status && !status.unavailable" variant="secondary" size="sm" class="focusable session-temp-open" :disabled="busy"
        @click="run(() => configClient.configOpenSessionTempFolder())">Open</AppButton>
      <AppButton v-if="status?.unavailable && !status.next?.withoutOld" variant="danger" size="sm" class="focusable session-temp-continue" :disabled="locked"
        @click="confirmIndex = 0; confirming = true">Continue without the old files</AppButton>
      <AdminOnlyHint :show="!isAdmin" />
    </template>

    <template #after>
      <div v-if="status?.old.length" class="session-temp-old">
        <p class="session-temp-note">Files are still in these old places. Helm deletes only what it copied and what has not changed since; the rest is yours to check.</p>
        <div v-for="root in status.old" :key="root" class="session-temp-old__row">
          <span class="session-temp-old__path">{{ root }}</span>
          <AppButton variant="secondary" size="sm" class="focusable" :disabled="busy"
            @click="run(() => configClient.configOpenSessionTempFolder(root))">Open</AppButton>
        </div>
      </div>
      <ConfirmDialog
        :visible="confirming"
        modal-id="confirm-session-temp-without-old"
        title="Continue without the old files?"
        ariaLabel="Confirm continuing without the old files"
        :buttons="[{ id: 'cancel', label: 'Keep waiting for the drive', variant: 'secondary' }, { id: 'continue', label: 'Continue without them', variant: 'danger' }]"
        :selected-index="confirmIndex"
        cancel-action-id="cancel"
        @update:visible="confirming = $event"
        @update:selected-index="confirmIndex = $event"
        @action="onConfirm"
        @cancel="confirming = false"
      >
        <p>Do this only when the drive is gone for good. From the next start, sessions begin with empty temp folders in the new place.
          Nothing is deleted: if the drive is back by then, its files are moved as usual, and later you still find them there.</p>
      </ConfirmDialog>
    </template>
  </FolderSetting>
</template>

<style scoped>
.session-temp-note {
  margin: var(--spacing-sm) 0;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  overflow-wrap: anywhere;
}

.session-temp-unavailable,
.session-temp-problem {
  color: var(--warning);
}

.session-temp-old {
  margin-top: var(--spacing-md);
}

.session-temp-old__row {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  margin-bottom: var(--spacing-xs);
}

.session-temp-old__path {
  flex: 1;
  min-width: 0;
  color: var(--text-primary);
  font-size: var(--font-size-sm);
  overflow-wrap: anywhere;
  user-select: text;
}
</style>
