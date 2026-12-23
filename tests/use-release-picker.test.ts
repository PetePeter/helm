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
    row('3.9.0', 'older'),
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

  it('keeps showing a cached list and says it is out of date', async () => {
    const { picker } = await mountPicker({
      ...LIST, stale: true, error: { kind: 'offline', message: 'Could not reach GitHub (fetch failed)' },
    });
    expect(picker.releases.value).toHaveLength(5);
    expect(picker.notice.value).toMatch(/last list/i);
  });
});

describe('what can be installed', () => {

  it('refuses the running version', async () => {
    const { picker } = await mountPicker();
    picker.selectedVersion.value = '3.11.1';
    expect(picker.canInstall.value).toBe(false);
  });
});

describe('installing a chosen version', () => {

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
    expect(update.updateInstall).toHaveBeenCalledWith('3.10.0');
  });
});
