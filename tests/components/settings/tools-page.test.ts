/**
 * ToolsPage — CLI type list + inline editor selection flow.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import ToolsPage from '../../../renderer/components/settings/tools/ToolsPage.vue';
import { resetToolEditorViewState } from '../../../renderer/components/settings/tools/tool-editor-view-state.js';

vi.mock('../../../renderer/ipc/clients.js', () => ({
  toolsClient: { toolsApiToolCatalog: async () => [] },
}));

const tool = (key: string, name: string) => ({ key, name, command: name.toLowerCase(), hasInitialPrompt: false, initialPromptCount: 0 });
const data = (name: string) => ({
  name, env: [], initialPromptDelay: 0, spawnCommand: '', resumeCommand: '', continueCommand: '', renameCommand: '',
  largeTextAsTempFile: false, submitSuffix: '\r', helmActions: { clear: '', compact: '', export: '' }, initialPrompt: [], provider: null,
});

function mountPage(overrides: Record<string, unknown> = {}) {
  const tools = [tool('a', 'Claude'), tool('b', 'Codex')];
  const calls: string[] = [];
  const props = {
    tools,
    bindingProfiles: [],
    validateName: () => null,
    load: async (key: string) => { calls.push(`load:${key}`); return data(tools.find((t) => t.key === key)?.name ?? key); },
    save: async () => true,
    add: async (kind: string) => { calls.push(`add:${kind}`); return 'new'; },
    setProvider: async () => true,
    clone: async () => 'copy',
    remove: async (key: string) => { calls.push(`remove:${key}`); },
    move: async () => {},
    ...overrides,
  };
  return { w: mount(ToolsPage, { props }), calls };
}

describe('ToolsPage', () => {
  beforeEach(resetToolEditorViewState);

  it('opens the first tool in the editor', async () => {
    const { w, calls } = mountPage();
    await flushPromises();
    expect(calls).toEqual(['load:a']);
    expect((w.find('#te-name').element as HTMLInputElement).value).toBe('Claude');
  });

  it('selecting another row loads that tool', async () => {
    const { w } = mountPage();
    await flushPromises();
    await w.findAll('.master-detail__row')[1].trigger('click');
    await flushPromises();
    expect(w.find('.tools-page__title').text()).toBe('Codex');
    expect((w.find('#te-name').element as HTMLInputElement).value).toBe('Codex');
  });

  it('keeps the open section tab when switching tools', async () => {
    const { w } = mountPage();
    await flushPromises();
    await w.findAll('button').find((b) => b.text() === 'Input')!.trigger('click');
    await w.findAll('.master-detail__row')[1].trigger('click');
    await flushPromises();
    expect(w.find('.tools-page__title').text()).toBe('Codex');
    expect(w.find('.pill-tabs__tab--active .pill-tabs__label').text()).toBe('Input');
    expect(w.find('#te-submit-suffix').exists()).toBe(true);
  });

  it('keeps the prior editor during a delayed selection and flushes edits to its tool', async () => {
    let resolveB!: (value: ReturnType<typeof data> | null) => void;
    const load = vi.fn((key: string) => key === 'b'
      ? new Promise<ReturnType<typeof data> | null>((resolve) => { resolveB = resolve; })
      : Promise.resolve(data('Claude')));
    const save = vi.fn(async () => true);
    const { w } = mountPage({ load, save });

    await flushPromises();
    await w.find('#te-name').setValue('Claude edited');
    await w.findAll('.master-detail__row')[1].trigger('click');
    await flushPromises();

    expect((w.find('#te-name').element as HTMLInputElement).value).toBe('Claude edited');

    resolveB(data('Codex'));
    await flushPromises();
    expect(save).toHaveBeenCalledWith('a', expect.objectContaining({ name: 'Claude edited' }));
    expect((w.find('#te-name').element as HTMLInputElement).value).toBe('Codex');
  });

  it.each(['null', 'error'])('does not keep the prior editor when the new load returns %s', async (outcome) => {
    const load = async (key: string) => {
      if (key === 'a') return data('Claude');
      if (outcome === 'error') throw new Error('tool unavailable');
      return null;
    };
    const { w } = mountPage({ load });

    await flushPromises();
    await w.findAll('.master-detail__row')[1].trigger('click');
    await flushPromises();

    expect(w.find('#te-name').exists()).toBe(false);
    expect(w.get('[role="alert"]').text()).toContain("Unable to load this tool's settings.");
  });

  it('Add asks for the kind, creates it, and selects it once it is in the list', async () => {
    const { w, calls } = mountPage();
    await flushPromises();
    await w.find('.master-detail__list-head button').trigger('click');
    const items = w.findAll('.tools-page__add-item');
    expect(items.map((i) => i.text())).toEqual(['CLI tool', 'API tool (Helm runs the model)', 'ComfyUI (image and video)']);
    await items[1].trigger('click');
    await flushPromises();
    expect(calls).toContain('add:api');
    expect(w.find('.tools-page__add-menu').exists()).toBe(false);
    await w.setProps({ tools: [tool('a', 'Claude'), tool('b', 'Codex'), tool('new', 'New CLI type')] });
    await flushPromises();
    expect(w.find('.master-detail__row--active').text()).toContain('New CLI type');
  });

  it('Delete, in the More menu, asks once more before removing', async () => {
    const { w, calls } = mountPage();
    await flushPromises();
    await w.findAll('.tools-page__head button').find((b) => b.text() === 'More')!.trigger('click');
    const del = () => w.findAll('.tools-page__menu button').find((b) => /delete/i.test(b.text()))!;
    await del().trigger('click');
    expect(calls).not.toContain('remove:a');
    expect(del().text()).toBe('Delete anyway');
    await del().trigger('click');
    expect(calls).toContain('remove:a');
  });
});
