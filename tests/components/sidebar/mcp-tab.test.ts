/**
 * McpTab component tests.
 *
 * @vitest-environment jsdom
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import McpTab from '../../../renderer/components/settings/pages/McpTab.vue';

describe('McpTab.vue', () => {
  beforeEach(() => {
    // Mock window.gamepadCli for McpCliSetup component
    (window as any).gamepadCli = {
      toolsGetAll: vi.fn().mockResolvedValue({ cliTypes: {} }),
    };
  });

  it('emits token updates while typing so the value is not lost when settings closes before blur', async () => {
    const wrapper = mount(McpTab, {
      props: {
        config: {
          enabled: true,
          port: 47373,
          authToken: '',
        },
      },
    });

    const tokenInput = wrapper.find('input[type="password"]');
    await tokenInput.setValue(' pasted-token ');

    expect(wrapper.emitted('update')).toContainEqual([{ authToken: 'pasted-token' }]);
  });
});
