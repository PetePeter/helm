/** @vitest-environment jsdom */
/**
 * The sandbox marker must show in a sandbox and NEVER in the real instance. The real SandboxBadge
 * runs; only the IPC answer is faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';

const ipc = vi.hoisted(() => ({ info: undefined as unknown, fail: false }));

vi.mock('../../../renderer/ipc/clients.js', () => ({
  appClient: {
    appGetSandbox: async () => {
      if (ipc.fail) throw new Error('no such channel');
      return ipc.info;
    },
  },
}));

import SandboxBadge from '../../../renderer/components/common/SandboxBadge.vue';

// An unmounted badge disconnects its title observer; a leaked one would re-prefix the next test's title.
enableAutoUnmount(afterEach);

beforeEach(() => {
  document.title = 'Helm';
  ipc.fail = false;
});

describe('SandboxBadge', () => {
  it('shows the sandbox name and prefixes the document title in a sandbox', async () => {
    ipc.info = { active: true, name: 'ux-review', dir: 'C:\\box', disabledServices: [] };
    const wrapper = mount(SandboxBadge);
    await flushPromises();

    expect(wrapper.get('[data-testid="sandbox-badge"]').text()).toBe('SANDBOX ux-review');
    expect(wrapper.get('[data-testid="sandbox-badge"]').attributes('title')).toContain('C:\\box');
    expect(document.title).toBe('[SANDBOX ux-review] Helm');
  });

  it('renders nothing in the real instance', async () => {
    ipc.info = { active: false, name: '', dir: '', disabledServices: [] };
    const wrapper = mount(SandboxBadge);
    await flushPromises();

    expect(wrapper.find('[data-testid="sandbox-badge"]').exists()).toBe(false);
    expect(document.title).toBe('Helm');
  });

  it('renders nothing, and does not break the app, when the main process predates the channel', async () => {
    ipc.fail = true;
    const wrapper = mount(SandboxBadge);
    await flushPromises();

    expect(wrapper.find('[data-testid="sandbox-badge"]').exists()).toBe(false);
  });
});
