/** @vitest-environment jsdom */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia } from 'pinia';
import AutoMemoryTab from '../../../renderer/components/settings/pages/AutoMemoryTab.vue';
let stored = { autoRecall: true, ideaPrompt: true };
const setCalls: Array<Record<string, unknown>> = [];

vi.mock('../../../renderer/ipc/clients.js', () => ({
  configClient: {
    configGetAutoMemory: vi.fn(async () => ({ success: true, settings: { ...stored } })),
    configSetAutoMemory: vi.fn(async (updates: Record<string, unknown>) => {
      setCalls.push(updates);
      stored = { ...stored, ...updates } as typeof stored;
      return { success: true, settings: { ...stored } };
    }),
    hooksGetSuggestionUsage: vi.fn(async () => ({ success: true, usage: { items: [], projects: [], totalWeight: 0 } })),
    hooksResetSuggestionUsage: vi.fn(async () => ({ success: true })),
  },
}));

async function factory() {
  const wrapper = mount(AutoMemoryTab, { attachTo: document.body, global: { plugins: [createPinia()] } });
  await flushPromises();
  return wrapper;
}

describe('AutoMemoryTab', () => {
  beforeEach(() => {
    stored = { autoRecall: true, ideaPrompt: true };
    setCalls.length = 0;
  });

  it('saves each switch on its own', async () => {
    const wrapper = await factory();
    expect(wrapper.findAll('input[type="checkbox"]')).toHaveLength(2);
    expect(wrapper.text()).toContain('Suggestion learning');
    const [autoRecall, ideaPrompt] = wrapper.findAll('input[type="checkbox"]');

    await autoRecall.setValue(false);
    await ideaPrompt.setValue(false);
    await flushPromises();

    expect(setCalls).toEqual([{ autoRecall: false }, { ideaPrompt: false }]);
    expect(stored).toMatchObject({ autoRecall: false, ideaPrompt: false });
  });
});
