/** @vitest-environment jsdom */
/**
 * Settings → Updates → "Install a specific version". The real UpdatesTab, the
 * real picker/install composables and the real release parser run; the IPC
 * boundary is a fake GitHub (a raw /releases payload run through the real
 * parseReleaseList, as update:listReleases does) plus a recording install.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { parseReleaseList } from '../../../src/session/update-checker.js';

const ipc = vi.hoisted(() => ({
  isAdmin: true,
  mode: 'auto' as 'auto' | 'manual',
  updateInstall: vi.fn(),
  updateListReleases: vi.fn(),
}));

vi.mock('../../../renderer/ipc/clients.js', () => ({
  profileClient: {
    profileActive: async () => ({ id: '1', name: 'Admin', hasPin: false, isAdmin: ipc.isAdmin }),
    profileList: async () => [],
    profileOnRegistryChanged: () => () => undefined,
  },
  updateClient: {
    updateGetMode: async () => ipc.mode,
    updateSetMode: vi.fn(async () => ({ success: true })),
    updateCheck: vi.fn(async () => ({ packaged: true, current: '3.11.1', update: null })),
    updateListReleases: (...args: unknown[]) => ipc.updateListReleases(...args),
    updateInstall: (...args: unknown[]) => ipc.updateInstall(...args),
  },
  appClient: { appGetVersion: async () => '3.11.1' },
  eventsClient: { onUpdateProgress: () => () => undefined },
}));

import UpdatesTab from '../../../renderer/components/settings/pages/UpdatesTab.vue';
import { resetUpdateStateForTesting } from '../../../renderer/composables/useUpdateCheck.js';

const dl = (v: string) => `https://github.com/PetePeter/helm/releases/download/v${v}/Helm-Setup-${v}.exe`;
const gh = (v: string, extra: Record<string, unknown> = {}) => ({
  tag_name: `v${v}`,
  html_url: `https://github.com/PetePeter/helm/releases/tag/v${v}`,
  draft: false,
  published_at: '2026-11-05T08:30:00Z',
  body: `Notes for ${v}`,
  assets: [{ name: `Helm-Setup-${v}.exe`, browser_download_url: dl(v), size: 10 }],
  ...extra,
});

const RAW = [
  gh('3.13.0-beta.1', { prerelease: true }),
  gh('3.14.0', { draft: true }),
  gh('3.12.0', { body: '- faster things\n<img src=x onerror=alert(1)>' }),
  gh('3.11.1'),
  gh('3.10.0'),
  gh('3.9.0', { assets: [] }),   // no Windows installer: not offered at all
];

function answer(over: Record<string, unknown> = {}) {
  const releases = parseReleaseList(RAW, '3.11.1');
  ipc.updateListReleases.mockResolvedValue({
    packaged: true, current: '3.11.1', releases, defaultVersion: '3.12.0', stale: false, ...over,
  });
}

let wrapper: VueWrapper | null = null;
async function open() {
  wrapper = mount(UpdatesTab, { attachTo: document.body });
  await flushPromises();
  return wrapper;
}
const picker = () => wrapper!.get('select.updates-version-select');
const installButton = () => wrapper!.get('.updates-version-install');
const dialog = () => document.body.querySelector('[role="dialog"]');

beforeEach(() => {
  resetUpdateStateForTesting();
  ipc.isAdmin = true;
  ipc.mode = 'auto';
  ipc.updateInstall.mockReset().mockResolvedValue({ success: true });
  ipc.updateListReleases.mockReset();
  answer();
});
afterEach(() => { wrapper?.unmount(); wrapper = null; document.body.innerHTML = ''; });

describe('version dropdown', () => {
  it('lists every stable release, defaults to the latest and labels the running one', async () => {
    await open();
    const select = picker().element as HTMLSelectElement;
    expect(select.value).toBe('3.12.0');
    const labels = Array.from(select.options).map(o => o.text);
    expect(labels).toEqual([
      'v3.12.0 — 2026/11/05',
      'v3.11.1 — 2026/11/05 (current)',
      'v3.10.0 — 2026/11/05',
    ]);
  });

  it('offers no entry for a release without a Windows installer', async () => {
    await open();
    const options = Array.from((picker().element as HTMLSelectElement).options);
    expect(options.map(o => o.value)).toEqual(['3.12.0', '3.11.1', '3.10.0']);
    expect(options.every(o => !o.disabled)).toBe(true);
  });

  it('shows the selected release\'s notes as plain text, never as markup', async () => {
    await open();
    const notes = wrapper!.get('.updates-notes');
    expect(notes.element.tagName).toBe('DETAILS');
    expect(notes.get('.updates-notes__body').text()).toContain('- faster things');
    expect(notes.find('img').exists()).toBe(false);
    expect(notes.get('.updates-notes__body').text()).toContain('<img src=x onerror=alert(1)>');
  });

  it('makes no GitHub request on open in manual mode, only when the user asks', async () => {
    ipc.mode = 'manual';
    await open();
    expect(ipc.updateListReleases).not.toHaveBeenCalled();
    expect(wrapper!.text()).toContain('Load versions');

    const load = wrapper!.findAll('button').find(b => b.text() === 'Load versions')!;
    await load.trigger('click');
    await flushPromises();
    expect(ipc.updateListReleases).toHaveBeenCalledTimes(1);
    expect((picker().element as HTMLSelectElement).value).toBe('3.12.0');
  });

  it('says why the list is missing when GitHub cannot be reached', async () => {
    answer({ releases: [], defaultVersion: null, error: { kind: 'offline', message: 'Could not reach GitHub (fetch failed)' } });
    await open();
    expect(wrapper!.get('.updates-version-notice').text()).toContain('Could not reach GitHub');
    expect(installButton().element).toHaveProperty('disabled', true);
  });
});

describe('installing a chosen version', () => {
  it('installs a newer release immediately with that release\'s installer', async () => {
    await open();
    await installButton().trigger('click');
    await flushPromises();
    expect(dialog()).toBeNull();
    expect(ipc.updateInstall).toHaveBeenCalledWith('3.12.0');
  });

  it('offers no picker in a dev build, which cannot install a release', async () => {
    answer({ packaged: false, releases: [], defaultVersion: null });
    await open();
    expect(wrapper!.find('select.updates-version-select').exists()).toBe(false);
    expect(wrapper!.find('.updates-version-install').exists()).toBe(false);
  });

  it('is disabled while the running version is selected', async () => {
    await open();
    await picker().setValue('3.11.1');
    expect(installButton().element).toHaveProperty('disabled', true);
  });

  it('confirms a downgrade with the warning text and installs only after Downgrade is pressed', async () => {
    await open();
    await picker().setValue('3.10.0');
    expect(installButton().text()).toContain('Downgrade');
    await installButton().trigger('click');
    await flushPromises();

    expect(dialog()?.textContent).toContain('Downgrade to v3.10.0? Settings written by newer versions may not be read.');
    expect(ipc.updateInstall).not.toHaveBeenCalled();

    const confirm = Array.from(dialog()!.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Downgrade')!;
    confirm.click();
    await flushPromises();
    expect(ipc.updateInstall).toHaveBeenCalledTimes(1);
    expect(ipc.updateInstall).toHaveBeenCalledWith('3.10.0');
  });

  it('installs nothing when the downgrade is cancelled', async () => {
    await open();
    await picker().setValue('3.10.0');
    await installButton().trigger('click');
    await flushPromises();
    const cancel = Array.from(dialog()!.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Keep current version')!;
    cancel.click();
    await flushPromises();
    expect(ipc.updateInstall).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it('is disabled for non-admins, who may still browse versions and notes', async () => {
    ipc.isAdmin = false;
    await open();
    expect(installButton().element).toHaveProperty('disabled', true);
    expect((picker().element as HTMLSelectElement).disabled).toBe(false);
  });
});
