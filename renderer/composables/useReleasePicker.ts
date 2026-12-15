/**
 * useReleasePicker — state behind Settings → Updates → "Install a specific
 * version". One instance per Updates tab; the list lives in main (cached,
 * ETag-revalidated), so this only mirrors the last answer.
 *
 * Which versions are installable, which need a downgrade confirm and what the
 * dropdown says are decided here, not in the template, so they are testable.
 * Installing hands the chosen release's own asset to the shared install path
 * in useUpdateCheck — one downloader, one restart flow.
 */

import { computed, ref } from 'vue';
import { updateClient } from '../ipc/clients';
import { installRelease } from './useUpdateCheck';
import { downgradeConfirmMessage, type ReleaseListItem } from '../../src/session/update-checker.js';
import type { ReleaseListResult } from '../../src/session/release-list.js';

/** `2026-11-05T08:30:00Z` -> `2026/11/05` (the app's date format). '' when absent. */
export function formatReleaseDate(iso: string): string {
  return /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10).replace(/-/g, '/') : '';
}

/** One dropdown row: `v3.10.0 — 2026/11/05 (current)`. */
export function releaseOptionLabel(release: ReleaseListItem): string {
  const date = formatReleaseDate(release.publishedAt);
  const flags = [
    release.isCurrent ? 'current' : '',
    release.hasInstaller ? '' : 'no Windows installer',
  ].filter(Boolean);
  return `v${release.version}${date ? ` — ${date}` : ''}${flags.length ? ` (${flags.join(', ')})` : ''}`;
}

function describeProblem(result: ReleaseListResult): string {
  const { error } = result;
  if (!error) return '';
  const cached = result.stale ? ' Showing the last list fetched.' : '';
  switch (error.kind) {
    case 'offline':
      return `Could not reach GitHub.${cached || ' Connect to the internet to see other versions.'}`;
    case 'rate-limited': {
      const when = error.retryAt
        ? ` Try again after ${new Date(error.retryAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`
        : '';
      return `GitHub rate limit reached.${when}${cached}`;
    }
    default:
      return `GitHub gave an unexpected answer (${error.message}).${cached}`;
  }
}

export function useReleasePicker() {
  const releases = ref<ReleaseListItem[]>([]);
  const selectedVersion = ref('');
  const loading = ref(false);
  const packaged = ref(true);
  const notice = ref('');
  /** False until the first list request has been answered (manual mode waits for the user). */
  const loaded = ref(false);
  const confirmingDowngrade = ref(false);

  const selected = computed(() => releases.value.find(r => r.version === selectedVersion.value) ?? null);
  const isDowngrade = computed(() => selected.value?.relation === 'older');
  const canInstall = computed(() =>
    packaged.value && selected.value !== null && selected.value.hasInstaller && selected.value.relation !== 'current');
  const downgradeMessage = computed(() => (selected.value ? downgradeConfirmMessage(selected.value.version) : ''));

  /** `force` is the Refresh button: skip main's short cache (it still honours rate limits). */
  async function load(force = false): Promise<void> {
    loading.value = true;
    try {
      const result = await updateClient.updateListReleases(force ? { force: true } : undefined);
      releases.value = result.releases;
      packaged.value = result.packaged;
      notice.value = describeProblem(result);
      const stillListed = result.releases.some(r => r.version === selectedVersion.value);
      if (!stillListed) selectedVersion.value = result.defaultVersion ?? '';
    } catch {
      // The channel itself never rejects; this is IPC trouble. Keep whatever list we had.
      notice.value = 'Could not load the release list.';
    } finally {
      loading.value = false;
      loaded.value = true;
    }
  }

  async function install(): Promise<void> {
    if (selected.value && canInstall.value) await installRelease(selected.value);
  }

  /** The Install button: older versions wait for the confirm, everything else goes. */
  async function requestInstall(): Promise<void> {
    if (!canInstall.value) return;
    if (isDowngrade.value) {
      confirmingDowngrade.value = true;
      return;
    }
    await install();
  }

  async function confirmDowngrade(): Promise<void> {
    if (!confirmingDowngrade.value) return;
    confirmingDowngrade.value = false;
    if (isDowngrade.value) await install();
  }

  function cancelDowngrade(): void {
    confirmingDowngrade.value = false;
  }

  return {
    releases, selectedVersion, selected, loading, loaded, packaged, notice,
    canInstall, isDowngrade, downgradeMessage, confirmingDowngrade,
    load, requestInstall, confirmDowngrade, cancelDowngrade,
  };
}
