/**
 * Sandbox guard on Settings → MCP → Global CLI Setup. Those snippets register Helm in the user's REAL
 * global CLI configs at THIS instance's port; run from a sandbox they would re-point the real CLIs at
 * a throwaway instance. Real component; only the preload surface is stubbed.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import McpCliSetup from '../../../renderer/components/settings/pages/McpCliSetup.vue';

async function mountWith(sandbox: unknown) {
  (window as any).gamepadCli = {
    toolsGetAll: vi.fn().mockResolvedValue({ cliTypes: {} }),
    appGetSandbox: vi.fn().mockResolvedValue(sandbox),
  };
  const wrapper = mount(McpCliSetup, { props: { endpoint: 'http://127.0.0.1:47683/mcp', tokenLiteral: 't' } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  return wrapper;
}

beforeEach(() => { (window as any).helmPlatform = 'win32'; });
afterEach(() => { delete (window as any).helmPlatform; delete (window as any).gamepadCli; });

describe('McpCliSetup in a sandbox', () => {
  it('disables every Run button, warns, and never emits run-in-shell', async () => {
    const wrapper = await mountWith({ active: true, name: 'ux', dir: 'C:\\box', disabledServices: [] });
    const runButtons = wrapper.findAll('button').filter(button => /Run in/.test(button.text()));

    expect(runButtons).toHaveLength(4);
    for (const button of runButtons) expect(button.attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-testid="sandbox-mcp-setup-warning"]').text()).toContain('REAL global CLI configs');

    await runButtons[0].trigger('click');
    expect(wrapper.emitted('run-in-shell')).toBeUndefined();
  });

  it('is unchanged in the real instance: Run works and no warning shows', async () => {
    const wrapper = await mountWith({ active: false, name: '', dir: '', disabledServices: [] });
    const runButtons = wrapper.findAll('button').filter(button => /Run in/.test(button.text()));

    expect(runButtons[0].attributes('disabled')).toBeUndefined();
    expect(wrapper.find('[data-testid="sandbox-mcp-setup-warning"]').exists()).toBe(false);
    await runButtons[0].trigger('click');
    expect(wrapper.emitted('run-in-shell')).toHaveLength(1);
  });
});
