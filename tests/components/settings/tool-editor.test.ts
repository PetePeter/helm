/**
 * ToolEditor — the inline, autosaving CLI type editor in Settings → Tools.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import ToolEditor, { type ToolEditorValues } from '../../../renderer/components/settings/tools/ToolEditor.vue';
import { settingsSaveState } from '../../../renderer/composables/useAutosave.js';
import { toolsClient } from '../../../renderer/ipc/clients.js';
import { resetToolEditorViewState } from '../../../renderer/components/settings/tools/tool-editor-view-state.js';

vi.mock('../../../renderer/ipc/clients.js', () => ({
  toolsClient: { toolsApiToolCatalog: vi.fn(async () => []) },
}));

const DEFAULT_DATA = {
  name: 'Tool',
  env: [] as Array<{ name: string; value: string }>,
  initialPromptDelay: 2000,
  spawnCommand: '',
  resumeCommand: '',
  continueCommand: '',
  renameCommand: '',
  helmPreambleForInterSession: true,
  largeTextAsTempFile: false,
  submitSuffix: '\\r',
  helmActions: { clear: '', compact: '', export: '' },
  initialPrompt: [] as Array<{ label: string; sequence: string }>,
  // Other / plain shell: a CLI tool's provider question is answered.
  provider: null as string | null,
};

type Saved = { key: string; values: ToolEditorValues };
let saves: Saved[];
let wrapper: VueWrapper | null = null;

function factory(props: Record<string, unknown> = {}) {
  wrapper = mount(ToolEditor, {
    props: {
      toolKey: 'tool-1',
      initialData: { ...DEFAULT_DATA },
      save: async (key: string, values: ToolEditorValues) => { saves.push({ key, values }); return true; },
      ...props,
    },
    attachTo: document.body,
  });
  return wrapper;
}

/** Let the autosave debounce elapse and the save settle. */
const settle = () => vi.advanceTimersByTimeAsync(600);
const lastSaved = () => saves[saves.length - 1]?.values;
const openTab = (w: VueWrapper, label: string) => w.findAll('.pill-tabs__label').find((p) => p.text() === label)!.trigger('click');
const checkboxRow = (w: VueWrapper, text: string) => w.findAll('.toggle-row').find((r) => r.text().includes(text))!.find('input');

beforeEach(() => {
  vi.useFakeTimers();
  resetToolEditorViewState();
  saves = [];
  vi.mocked(toolsClient.toolsApiToolCatalog).mockResolvedValue([]);
  settingsSaveState.status = 'idle';
});
afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.useRealTimers();
});

describe('ToolEditor', () => {
  it('opening a tool is not an edit: nothing is saved', async () => {
    factory({ initialData: { ...DEFAULT_DATA, spawnCommand: 'claude' } });
    await settle();
    expect(saves).toEqual([]);
  });

  it('does not save when the API catalog arrives, but still autosaves API edits', async () => {
    vi.mocked(toolsClient.toolsApiToolCatalog).mockResolvedValue([
      { name: 'tool-a', description: 'A', source: 'native' },
      { name: 'tool-b', description: 'B', source: 'native' },
    ]);
    const w = factory({
      initialData: {
        ...DEFAULT_DATA,
        api: { baseUrl: 'http://127.0.0.1:8080/v1', model: 'model', allowedTools: ['tool-b', 'tool-a'] },
      },
    });

    await settle();
    expect(saves).toEqual([]);

    await w.find('#te-api-model').setValue('edited-model');
    await settle();

    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({ key: 'tool-1', values: { api: { model: 'edited-model', allowedTools: ['tool-a', 'tool-b'] } } });
  });

  it('a pending edit is written to the tool it was made on when the selection changes', async () => {
    const w = factory();
    await openTab(w, 'Launch & resume');
    await w.find('#te-spawn').setValue('first');
    await w.setProps({ toolKey: 'tool-2', initialData: { ...DEFAULT_DATA, name: 'Other' } });
    await settle();
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({ key: 'tool-1', values: { spawnCommand: 'first' } });
    await openTab(w, 'Basics');
    expect((w.find('#te-name').element as HTMLInputElement).value).toBe('Other');
  });

  it('saves a queued edit to the old tool before switching forms', async () => {
    let finishFirst: ((ok: boolean) => void) | undefined;
    const save = vi.fn((key: string, values: ToolEditorValues) => {
      saves.push({ key, values });
      if (saves.length === 1) return new Promise<boolean>((resolve) => { finishFirst = resolve; });
      return Promise.resolve(true);
    });
    const w = factory({ save });
    await openTab(w, 'Launch & resume');

    await w.find('#te-spawn').setValue('first');
    await vi.advanceTimersByTimeAsync(500);
    expect(saves).toHaveLength(1);

    await w.find('#te-spawn').setValue('last');
    await vi.advanceTimersByTimeAsync(500);
    await w.setProps({ toolKey: 'tool-2', initialData: { ...DEFAULT_DATA, name: 'Other' } });

    finishFirst!(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(saves).toHaveLength(2);
    expect(saves[1]).toMatchObject({ key: 'tool-1', values: { spawnCommand: 'last' } });
    await openTab(w, 'Basics');
    expect((w.find('#te-name').element as HTMLInputElement).value).toBe('Other');
  });

  it('saves env, prompts and toggles in the payload shape the IPC expects', async () => {
    const w = factory({
      initialData: { ...DEFAULT_DATA, env: [{ name: 'COPILOT_MODEL', value: 'qwen' }], initialPrompt: [{ label: 'greet', sequence: 'hello' }] },
    });
    await openTab(w, 'Input');
    await checkboxRow(w, 'file path').setValue(true);
    await w.findAll('button').find((b) => b.text() === '+ Helm session init')!.trigger('click');
    await settle();
    expect(lastSaved()).toMatchObject({
      env: [{ name: 'COPILOT_MODEL', value: 'qwen' }],
      largeTextAsTempFile: true,
      _promptItems: [
        { label: 'greet', sequence: 'hello' },
        { label: 'Helm session init', sequence: 'Call session_info to get Helm MCP initial information.{Enter}' },
      ],
    });
  });

  it('manual context warnings: red <= amber is refused with an inline error, then saved once fixed', async () => {
    const w = factory();
    await openTab(w, 'Context & cache');
    expect(w.find('#te-context-amber').exists()).toBe(false);
    await checkboxRow(w, 'Manual context warnings').setValue(true);
    await w.find('#te-context-amber').setValue(120_000);
    await w.find('#te-context-red').setValue(100_000);
    await settle();
    expect(saves.filter((s) => s.values.contextLimits)).toHaveLength(0);
    expect(w.find('[role="alert"]').text()).toContain('Red must be above amber');
    expect(settingsSaveState.status).toBe('error');

    await w.find('#te-context-red').setValue(150_000);
    await settle();
    expect(lastSaved()?.contextLimits).toEqual({ amber: 120_000, red: 150_000 });
  });

  it('a clashing display name shows the error, is not saved, and saves once unique', async () => {
    const w = factory({
      validateName: (name: string) => (name.trim() === 'Codex' ? 'A CLI type named "Codex" already exists.' : null),
    });
    await w.find('#te-name').setValue('Codex');
    await settle();
    expect(saves).toHaveLength(0);
    expect(w.find('.te-error').text()).toContain('already exists');
    expect(settingsSaveState.message).toContain('already exists');

    await w.find('#te-name').setValue('Codex Next');
    await settle();
    expect(w.find('.te-error').exists()).toBe(false);
    expect(lastSaved()?.name).toBe('Codex Next');
  });

  it('provider is written at once on its own channel, and reverts with an error when refused', async () => {
    const calls: Array<[string, string | null]> = [];
    let ok = true;
    const w = factory({
      initialData: { ...DEFAULT_DATA, provider: 'claude' },
      setProvider: async (key: string, provider: string | null) => { calls.push([key, provider]); return ok; },
    });
    const select = () => w.find('#te-provider').element as HTMLSelectElement;
    expect(select().value).toBe('claude');
    await w.find('#te-provider').setValue('codex');
    await settle();
    expect(calls).toEqual([['tool-1', 'codex']]);
    expect(saves).toEqual([]);

    ok = false;
    await w.find('#te-provider').setValue('other');
    await settle();
    expect(calls[1]).toEqual(['tool-1', null]);
    expect(select().value).toBe('codex');
    expect(w.find('[role="alert"]').text()).toContain('Could not save the provider');
  });

  it('does not save a CLI tool with no provider chosen, says why, and saves once Other / plain shell is picked', async () => {
    const w = factory({
      initialData: { ...DEFAULT_DATA, provider: undefined },
      setProvider: async () => true,
    });
    expect((w.find('#te-provider').element as HTMLSelectElement).value).toBe('');

    await w.find('#te-name').setValue('My agent');
    await settle();
    expect(saves).toEqual([]);
    expect(w.find('[role="alert"]').text()).toContain('Choose a provider (Other / plain shell if none fits)');

    await w.find('#te-provider').setValue('other');
    await w.find('#te-name').setValue('My agent 2');
    await settle();
    expect(lastSaved()?.name).toBe('My agent 2');
  });

  describe('cache timer: one Default / Custom / Off control', () => {
    const mode = (w: VueWrapper, label: string) => w.findAll('.te-seg__opt').find((b) => b.text().startsWith(label))!;

    it('loads absent as Default, N as Custom N, 0 as Off', async () => {
      const def = factory();
      await openTab(def, 'Context & cache');
      expect(mode(def, 'Default').attributes('aria-checked')).toBe('true');
      expect(def.find('#te-cache-minutes').exists()).toBe(false);
      def.unmount();
      const custom = factory({ initialData: { ...DEFAULT_DATA, cacheExpireMinutes: 90 } });
      await openTab(custom, 'Context & cache');
      expect(mode(custom, 'Custom').attributes('aria-checked')).toBe('true');
      expect((custom.find('#te-cache-minutes').element as HTMLInputElement).value).toBe('90');
      custom.unmount();
      const off = factory({ initialData: { ...DEFAULT_DATA, cacheExpireMinutes: 0 } });
      await openTab(off, 'Context & cache');
      expect(mode(off, 'Off').attributes('aria-checked')).toBe('true');
      expect(off.find('#te-keep-warm').attributes('disabled')).toBeDefined();
    });

    it('saves Default as null, Custom as its minutes, Off as 0', async () => {
      const w = factory();
      await openTab(w, 'Context & cache');
      await mode(w, 'Custom').trigger('click');
      await w.find('#te-cache-minutes').setValue(45);
      await settle();
      expect(lastSaved()?.cacheExpireMinutes).toBe(45);
      await mode(w, 'Off').trigger('click');
      await settle();
      expect(lastSaved()?.cacheExpireMinutes).toBe(0);
      await mode(w, 'Default').trigger('click');
      await settle();
      expect(lastSaved()?.cacheExpireMinutes).toBeNull();
    });

    it('refuses Custom minutes below 1 with an inline error and saves nothing', async () => {
      const w = factory();
      await openTab(w, 'Context & cache');
      await mode(w, 'Custom').trigger('click');
      await settle();
      const before = saves.length;
      await w.find('#te-cache-minutes').setValue(0);
      await settle();
      expect(saves).toHaveLength(before);
      expect(w.find('[role="alert"]').text()).toContain('The minimum is 1 minute. Choose Off for no timer.');
    });
  });

  it('shows Helm-managed env vars read-only and never saves them', async () => {
    const w = factory();
    await openTab(w, 'Launch & resume');
    const managed = w.findAll('.te-env-item--readonly input').map((i) => (i.element as HTMLInputElement).value);
    expect(managed).toEqual(expect.arrayContaining(['HELM_MCP_TOKEN', 'HELM_SESSION_ID', 'HELM_SESSION_NAME']));
    await w.findAll('button').find((b) => b.text() === '+ Add variable')!.trigger('click');
    await w.find('#te-env-name-0').setValue('A');
    await settle();
    expect(lastSaved()?.env).toEqual([{ name: 'A', value: '' }]);
  });
});
