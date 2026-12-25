/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import SessionTempFolderTab from '../../../renderer/components/settings/pages/SessionTempFolderTab.vue';
import type { SessionTempFolderStatus } from '../../../src/types/session-temp-folder.js';

const ipc = vi.hoisted(() => ({ isAdmin: true, status: {} as unknown, choose: vi.fn(), continueWithout: vi.fn(), open: vi.fn() }));
vi.mock('../../../renderer/ipc/clients.js', () => ({
  profileClient: {
    profileActive: async () => ({ id: '1', name: 'Main', hasPin: false, isAdmin: ipc.isAdmin }),
    profileList: async () => [],
    profileOnRegistryChanged: () => () => undefined,
  },
  recycleBinClient: { recycleBinTempUsage: async () => ({ totalBytes: 5 * 1024 * 1024, binBytes: 0, deletingBytes: 0 }) },
  configClient: {
    configGetSessionTempFolder: async () => ipc.status,
    configChooseSessionTempFolder: () => ipc.choose(),
    configContinueWithoutOldSessionTemp: () => ipc.continueWithout(),
    configOpenSessionTempFolder: (root?: string) => ipc.open(root),
  },
}));

const DEFAULT: SessionTempFolderStatus = { path: 'C:\\app\\Helm\\stmp', isDefault: true, old: [] };
let wrapper: VueWrapper;
async function open(status: SessionTempFolderStatus) {
  ipc.status = status;
  wrapper = mount(SessionTempFolderTab, { attachTo: document.body });
  await flushPromises();
}
const click = async (selector: string) => { await wrapper.get(selector).trigger('click'); await flushPromises(); };

beforeEach(() => { ipc.isAdmin = true; [ipc.choose, ipc.continueWithout, ipc.open].forEach(mock => mock.mockReset()); });
afterEach(() => { wrapper.unmount(); document.body.innerHTML = ''; });

describe('Session temp folder page', () => {
  it('shows the present place, and after a choice what the restart will do and how much is copied', async () => {
    await open(DEFAULT);
    expect(wrapper.get('.session-temp-path').text()).toBe('C:\\app\\Helm\\stmp');
    expect(wrapper.find('.session-temp-default').exists()).toBe(false);
    ipc.choose.mockResolvedValue({ success: true, status: { ...DEFAULT, next: { path: 'D:\\big', isDefault: false, withoutOld: false } } });
    await click('.session-temp-choose');
    expect(wrapper.get('.session-temp-next').text()).toMatch(/restart.*D:\\big.*5(\.0)? MB/s);
    expect(wrapper.find('.session-temp-cancel').exists()).toBe(true);
  });

  it('shows why a change was refused', async () => {
    await open(DEFAULT);
    ipc.choose.mockResolvedValue({ success: false, status: DEFAULT, error: 'Empty the recycle bin first' });
    await click('.session-temp-choose');
    expect(wrapper.get('[role="alert"]').text()).toBe('Empty the recycle bin first');
  });

  it('goes on without a lost folder only after a confirmation', async () => {
    await open({ path: 'D:\\big\\stmp', isDefault: false, unavailable: 'D:\\big\\stmp cannot be reached', old: [] });
    expect(wrapper.find('.session-temp-open').exists()).toBe(false);
    await click('.session-temp-continue');
    expect(ipc.continueWithout).not.toHaveBeenCalled();
    ipc.continueWithout.mockResolvedValue({ success: true, status: DEFAULT });
    [...document.querySelectorAll('button')].find(button => button.textContent?.includes('Continue without them'))!.click();
    await flushPromises();
    expect(ipc.continueWithout).toHaveBeenCalledTimes(1);
  });

  it('lists old places with files and opens them; a profile that is not an admin can only look', async () => {
    ipc.isAdmin = false;
    await open({ ...DEFAULT, old: ['D:\\big\\stmp'] });
    ipc.open.mockResolvedValue({ success: true });
    await click('.session-temp-old button');
    expect(ipc.open).toHaveBeenCalledWith('D:\\big\\stmp');
    expect(wrapper.get('.session-temp-choose').attributes('disabled')).toBeDefined();
  });
});
