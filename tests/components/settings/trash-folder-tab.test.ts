/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import TrashFolderTab from '../../../renderer/components/settings/pages/TrashFolderTab.vue';

const ipc = vi.hoisted(() => ({ isAdmin: true, path: null as string | null, choose: vi.fn(), clear: vi.fn() }));
vi.mock('../../../renderer/ipc/clients.js', () => ({
  profileClient: {
    profileActive: async () => ({ id: '1', name: 'Main', hasPin: false, isAdmin: ipc.isAdmin }),
    profileList: async () => [],
    profileOnRegistryChanged: () => () => undefined,
  },
  configClient: {
    configGetTrashFolder: async () => ipc.path,
    configChooseTrashFolder: () => ipc.choose(),
    configClearTrashFolder: () => ipc.clear(),
    configOpenTrashFolder: async () => ({ success: false, error: 'the drive does not answer' }),
  },
}));

let wrapper: VueWrapper;
async function open() {
  wrapper = mount(TrashFolderTab);
  await flushPromises();
}
const click = async (selector: string) => { await wrapper.get(selector).trigger('click'); await flushPromises(); };

beforeEach(() => { ipc.isAdmin = true; ipc.path = null; ipc.choose.mockReset(); ipc.clear.mockReset(); });
afterEach(() => wrapper.unmount());

describe('Trash folder page', () => {
  it('goes from off to a chosen folder and back', async () => {
    await open();
    expect(wrapper.text()).toContain('Off: no folder chosen');
    expect(wrapper.find('.trash-folder-open').exists()).toBe(false);
    ipc.choose.mockResolvedValue({ success: true, path: 'D:\\trash' });
    await click('.trash-folder-choose');
    expect(wrapper.get('.trash-folder-path').text()).toBe('D:\\trash');
    ipc.clear.mockResolvedValue({ success: true, path: null });
    await click('.trash-folder-off');
    expect(wrapper.text()).toContain('Off: no folder chosen');
  });

  it('shows why a folder was refused and keeps the one that is set; the next success clears it', async () => {
    ipc.path = 'D:\\trash';
    await open();
    ipc.choose.mockResolvedValueOnce({ success: false, path: 'D:\\trash', error: 'in a project' });
    await click('.trash-folder-choose');
    expect(wrapper.get('[role="alert"]').text()).toBe('in a project');
    expect(wrapper.get('.trash-folder-path').text()).toBe('D:\\trash');
    ipc.choose.mockResolvedValueOnce({ success: true, path: 'E:\\trash' });
    await click('.trash-folder-choose');
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    await click('.trash-folder-open');
    expect(wrapper.get('[role="alert"]').text()).toBe('the drive does not answer');
  });

  it('lets a profile that is not an admin look and open, not change', async () => {
    ipc.isAdmin = false;
    ipc.path = 'D:\\trash';
    await open();
    expect(wrapper.get('.trash-folder-choose').attributes('disabled')).toBeDefined();
    expect(wrapper.get('.trash-folder-off').attributes('disabled')).toBeDefined();
    expect(wrapper.get('.trash-folder-open').attributes('disabled')).toBeUndefined();
    expect(wrapper.text()).toContain('Admin only');
  });
});
