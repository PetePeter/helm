<script setup lang="ts">
import AppButton from '../../common/AppButton.vue';
/**
 * UpdatesTab.vue: self-update settings — launch-time check on/off + Check now,
 * plus a picker for installing any published release (including older ones).
 */
import { computed, onMounted, ref } from 'vue';
import ConfirmDialog from '../../modals/ConfirmDialog.vue';
import { appClient, updateClient } from '../../../ipc/clients.js';
import { checkForAppUpdateNow, installStatus, installUpdate, updateOffer } from '../../../composables/useUpdateCheck.js';
import { releaseOptionLabel, useReleasePicker } from '../../../composables/useReleasePicker.js';
import { useActiveProfileRole } from '../../../composables/useActiveProfileRole.js';
import AdminOnlyHint from '../primitives/AdminOnlyHint.vue';

type UpdateCheckMode = 'auto' | 'manual';

const mode = ref<UpdateCheckMode>('auto');
const version = ref('');
const status = ref('');
const checking = ref(false);
const { isAdmin } = useActiveProfileRole();
const {
  releases, selectedVersion, selected, loading, loaded, packaged, notice,
  canInstall, isDowngrade, downgradeMessage, confirmingDowngrade,
  load: loadReleases, requestInstall, confirmDowngrade, cancelDowngrade,
} = useReleasePicker();
const confirmIndex = ref(0);

const installInFlight = computed(() => installStatus.value !== '' && !installStatus.value.startsWith('Update failed'));
const versionInstallLabel = computed(() => {
  const v = selected.value;
  if (!v) return 'Install';
  if (v.relation === 'current') return 'Running this version';
  return isDowngrade.value ? `Downgrade to v${v.version}` : `Install v${v.version}`;
});

onMounted(async () => {
  [mode.value, version.value] = await Promise.all([updateClient.updateGetMode(), appClient.appGetVersion()]);
  // 'manual' means no GitHub request until the user asks — opening this tab is not asking.
  if (mode.value === 'auto') await loadReleases();
});

function onConfirmAction(action: string): void {
  if (action === 'downgrade' && isAdmin.value) void confirmDowngrade();
  else cancelDowngrade();
}

async function onModeChange(event: Event): Promise<void> {
  if (!isAdmin.value) return;
  const next = (event.target as HTMLSelectElement).value as UpdateCheckMode;
  const result = await updateClient.updateSetMode(next);
  if (result.success) mode.value = next;
  else status.value = result.error ?? 'Could not save setting';
}

function onInstallUpdate(): void {
  if (isAdmin.value) void installUpdate();
}

function onInstallVersion(): void {
  if (isAdmin.value) void requestInstall();
}

async function onCheckNow(): Promise<void> {
  checking.value = true;
  status.value = 'Checking…';
  try {
    status.value = await checkForAppUpdateNow();
  } finally {
    checking.value = false;
  }
}
</script>

<template>
  <div class="settings-updates-panel">
    <div class="settings-panel__header">
      <span class="settings-panel__title">Updates</span>
    </div>

    <div class="settings-help">
      <p>Running <strong>Helm v{{ version }}</strong>. Updates come from GitHub releases; accepting one
        downloads, installs silently and restarts Helm with your sessions resumed.</p>
    </div>

    <label class="updates-setting">
      <span>Check for updates</span>
      <select class="app-select app-select--secondary app-select--sm focusable" :value="mode" :disabled="!isAdmin" @change="onModeChange">
        <option value="auto">Automatically at launch</option>
        <option value="manual">Manually only</option>
      </select>
    </label>
    <AdminOnlyHint :show="!isAdmin" />

    <div class="updates-setting">
      <AppButton variant="secondary" size="sm" class="focusable" :disabled="checking" @click="onCheckNow">Check now</AppButton>
      <AppButton variant="primary" size="sm"
        v-if="updateOffer"
        class="focusable updates-install"
        :disabled="!isAdmin || installInFlight"
        @click="onInstallUpdate"
      >Update to v{{ updateOffer.version }}</AppButton>
      <span v-if="installStatus || status" class="updates-status">{{ installStatus || status }}</span>
    </div>

    <div class="updates-versions">
      <div class="updates-versions__title">Install a specific version</div>
      <!-- A dev build cannot install a release: no picker, only the notice saying so. -->
      <div v-if="packaged" class="updates-setting">
        <select
          v-model="selectedVersion"
          class="app-select app-select--secondary app-select--sm focusable updates-version-select"
          aria-label="Helm version"
          :disabled="loading || releases.length === 0"
        >
          <option v-for="release in releases" :key="release.version" :value="release.version">{{ releaseOptionLabel(release) }}</option>
        </select>
        <AppButton variant="primary" size="sm"
          class="focusable updates-version-install"
          :disabled="!isAdmin || !canInstall || installInFlight"
          @click="onInstallVersion"
        >{{ versionInstallLabel }}</AppButton>
        <AppButton variant="secondary" size="sm" class="focusable" :disabled="loading" @click="loadReleases(true)">{{ loaded ? 'Refresh' : 'Load versions' }}</AppButton>
      </div>
      <p v-if="!loaded && !loading" class="updates-version-notice">Update checks are manual — press Load versions to list releases from GitHub.</p>
      <p v-if="notice" class="updates-version-notice" role="status">{{ notice }}</p>
      <p v-if="loaded && !packaged" class="updates-version-notice">Dev build — install a version from a packaged app.</p>

      <details v-if="selected" :key="selected.version" class="updates-notes">
        <summary>Release notes — v{{ selected.version }}</summary>
        <!-- Plain text on purpose: release bodies are untrusted, so never v-html. -->
        <pre class="updates-notes__body">{{ selected.notes || 'No release notes published.' }}</pre>
      </details>
    </div>

    <ConfirmDialog
      :visible="confirmingDowngrade"
      modal-id="confirm-version-downgrade"
      title="Downgrade Helm?"
      aria-label="Confirm downgrade"
      :buttons="[{ id: 'cancel', label: 'Keep current version', variant: 'secondary' }, { id: 'downgrade', label: 'Downgrade', variant: 'danger' }]"
      :selected-index="confirmIndex"
      cancel-action-id="cancel"
      @update:visible="value => { if (!value) cancelDowngrade(); }"
      @update:selected-index="confirmIndex = $event"
      @action="onConfirmAction"
      @cancel="cancelDowngrade"
    >
      <p class="updates-downgrade-copy">{{ downgradeMessage }}</p>
    </ConfirmDialog>
  </div>
</template>

<style scoped>
.updates-setting {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  padding: var(--spacing-sm) 0;
  color: var(--text-primary);
  font-size: var(--font-size-sm);
}

.updates-status {
  color: var(--text-secondary);
}

.updates-versions {
  margin-top: var(--spacing-md);
  border-top: 1px solid var(--border);
  padding-top: var(--spacing-sm);
}

.updates-versions__title {
  color: var(--text-primary);
  font-size: var(--font-size-sm);
  font-weight: 600;
}

.updates-version-notice {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
}

.updates-notes {
  margin-top: var(--spacing-sm);
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
}

.updates-notes summary {
  cursor: pointer;
}

.updates-notes__body {
  margin: var(--spacing-xs) 0 0;
  padding: var(--spacing-sm);
  max-height: 240px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-primary);
  color: var(--text-primary);
  font: inherit;
  font-size: var(--font-size-sm);
  white-space: pre-wrap;
  word-break: break-word;
}

.updates-downgrade-copy {
  padding: 0 18px;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  line-height: 1.5;
}
</style>
