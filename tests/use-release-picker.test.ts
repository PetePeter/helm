/**
 * useReleasePicker — selection, downgrade-confirm and install behaviour behind
 * Settings → Updates → "Install a specific version". The real composable and
 * the real useUpdateCheck install path run; only the preload IPC boundary is
 * faked. Modules are re-imported per test because a successful install leaves
 * useUpdateCheck's in-flight flag set (the app is about to quit).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

const update = vi.hoisted(() => ({
  updateListReleases: vi.fn(),
  updateInstall: vi.fn(),
}));

vi.mock('../renderer/ipc/clients', () => ({
  updateClient: update,
  eventsClient: { onUpdateProgress: () => () => {} },
}));

const dl = (v: string) => `https://github.com/PetePeter/helm/releases/download/v${v}/Helm-Setup-${v}.exe`;
const row = (version: string, relation: 'newer' | 'current' | 'older', over: Record<string, unknown> = {}) => ({
  version,
  tag: `v${version}`,
  publishedAt: '2026-11-05T08:30:00Z',
  releaseUrl: `https://github.com/PetePeter/helm/releases/tag/v${version}`,
  notes: `notes ${version}`,
  installerUrl: dl(version),
  hasInstaller: true,
  isCurrent: relation === 'current',
  relation,
  ...over,
});

const LIST = {
  packaged: true,
  current: '3.11.1',
  stale: false,
  defaultVersion: '3.13.0',
  releases: [
    row('3.13.0', 'newer'),
    row('3.12.0', 'newer'),
    row('3.11.1', 'current'),
    row('3.10.0', 'older'),
    row('3.9.0', 'older', { hasInstaller: false, installerUrl: null }),
  ],
};

async function mountPicker(result: unknown = LIST) {
  vi.resetModules();
  update.updateListReleases.mockResolvedValue(result);
  const mod = await import('../renderer/composables/useReleasePicker');
  const picker = mod.useReleasePicker();
  await picker.load();
  return { picker, mod };
}

beforeEach(() => {
  vi.clearAllMocks();
  update.updateInstall.mockResolvedValue({ success: true });
});

describe('loading', () => {
  it('preselects the latest release', async () => {
    const { picker } = await mountPicker();
    expect(picker.selectedVersion.value).toBe('3.13.0');
    expect(picker.releases.value).toHaveLength(5);
  });

  it('keeps the user\'s selection across a refresh when that version is still listed', async () => {
    const { picker } = await mountPicker();
    picker.selectedVersion.value = '3.10.0';
    await picker.load(true);
    expect(update.updateListReleases).toHaveBeenLastCalledWith({ force: true });
    expect(picker.selectedVersion.value).toBe('3.10.0');
  });

  it('says so when GitHub cannot be reached and there is no list', async () => {
    const { picker } = await mountPicker({
      packaged: true, current: '3.11.1', releases: [], defaultVersion: null, stale: false,
      error: { kind: 'offline', message: 'Could not reach GitHub (fetch failed)' },
    });
    expect(picker.releases.value).toEqual([]);
    expect(picker.notice.value).toContain('Could not reach GitHub');
    expect(picker.canInstall.value).toBe(false);
  });

  it('keeps showing a cached list and says it is out of date', async () => {
    const { picker } = await mountPicker({
      ...LIST, stale: true, error: { kind: 'offline', message: 'Could not reach GitHub (fetch failed)' },
    });
    expect(picker.releases.value).toHaveLength(5);
    expect(picker.notice.value).toMatch(/last list/i);
  });

  it('tells the user when a rate-limited list can be refreshed again', async () => {
    const retryAt = new Date(2026, 11, 16, 14, 5).getTime();
    const { picker } = await mountPicker({
      packaged: true, current: '3.11.1', releases: [], defaultVersion: null, stale: false,
      error: { kind: 'rate-limited', message: 'GitHub rate limit reached', retryAt },
    });
    expect(picker.notice.value).toContain('rate limit');
    expect(picker.notice.value).toContain(new Date(retryAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
  });

  it('survives the IPC call itself failing', async () => {
    vi.resetModules();
    update.updateListReleases.mockRejectedValue(new Error('ipc down'));
    const { useReleasePicker } = await import('../renderer/composables/useReleasePicker');
    const picker = useReleasePicker();
    await picker.load();
    expect(picker.releases.value).toEqual([]);
    expect(picker.notice.value).not.toBe('');
  });
});

describe('what can be installed', () => {
  it('allows newer and older releases that have an installer', async () => {
    const { picker } = await mountPicker();
    for (const version of ['3.13.0', '3.12.0', '3.10.0']) {
      picker.selectedVersion.value = version;
      expect(picker.canInstall.value, version).toBe(true);
    }
  });

  it('refuses the running version and releases with no Windows installer', async () => {
    const { picker } = await mountPicker();
    picker.selectedVersion.value = '3.11.1';
    expect(picker.canInstall.value).toBe(false);
    picker.selectedVersion.value = '3.9.0';
    expect(picker.canInstall.value).toBe(false);
  });

  it('refuses everything in a dev build', async () => {
    const { picker } = await mountPicker({ ...LIST, packaged: false });
    expect(picker.canInstall.value).toBe(false);
  });
});

describe('installing a chosen version', () => {
  it('installs a newer release straight away with that release\'s asset', async () => {
    const { picker } = await mountPicker();
    picker.selectedVersion.value = '3.12.0';
    await picker.requestInstall();
    expect(picker.confirmingDowngrade.value).toBe(false);
    expect(update.updateInstall).toHaveBeenCalledTimes(1);
    expect(update.updateInstall).toHaveBeenCalledWith(dl('3.12.0'));
  });

  it('asks before downgrading and installs nothing until confirmed', async () => {
    const { picker } = await mountPicker();
    picker.selectedVersion.value = '3.10.0';
    expect(picker.isDowngrade.value).toBe(true);
    await picker.requestInstall();
    expect(picker.confirmingDowngrade.value).toBe(true);
    expect(picker.downgradeMessage.value).toBe('Downgrade to v3.10.0? Settings written by newer versions may not be read.');
    expect(update.updateInstall).not.toHaveBeenCalled();

    await picker.confirmDowngrade();
    expect(picker.confirmingDowngrade.value).toBe(false);
    expect(update.updateInstall).toHaveBeenCalledWith(dl('3.10.0'));
  });

  it('cancelling the downgrade installs nothing', async () => {
    const { picker } = await mountPicker();
    picker.selectedVersion.value = '3.10.0';
    await picker.requestInstall();
    picker.cancelDowngrade();
    expect(picker.confirmingDowngrade.value).toBe(false);
    expect(update.updateInstall).not.toHaveBeenCalled();
  });

  it('does nothing for a version that cannot be installed', async () => {
    const { picker } = await mountPicker();
    picker.selectedVersion.value = '3.9.0';
    await picker.requestInstall();
    await picker.confirmDowngrade();
    expect(update.updateInstall).not.toHaveBeenCalled();
  });
});

describe('releaseOptionLabel', () => {
  it('labels the running version and installer-less releases, with a yyyy/mm/dd date', async () => {
    const { mod } = await mountPicker();
    const { releaseOptionLabel } = mod;
    expect(releaseOptionLabel(row('3.11.1', 'current'))).toBe('v3.11.1 — 2026/11/05 (current)');
    expect(releaseOptionLabel(row('3.9.0', 'older', { hasInstaller: false, installerUrl: null }))).toBe('v3.9.0 — 2026/11/05 (no Windows installer)');
    expect(releaseOptionLabel(row('3.8.0', 'older', { publishedAt: '' }))).toBe('v3.8.0');
  });
});
